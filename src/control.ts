import { Redis } from "ioredis";
import { env, setting } from "./db.ts";
import { randomUUID } from "node:crypto";
import { Counter, Histogram, Gauge, register } from "prom-client";
export { register };
export const actions = new Counter({
  name: "flow_actions_total",
  help: "Operations by outcome",
  labelNames: ["kind"],
});
// Expose zero rates before the first duplicate or retry.
for (const kind of ["accepted", "duplicate", "SUCCEEDED", "RETRY_WAIT"])
  actions.inc({ kind }, 0);
export const latency = new Histogram({
  name: "flow_seconds",
  help: "Elapsed seconds",
  labelNames: ["kind"],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30, 60, 300],
});
export const gauge = new Gauge({
  name: "flow_status",
  help: "Service and backlog indicators",
  labelNames: ["kind"],
});
export const connection = { url: env.REDIS_URL ?? "redis://127.0.0.1:6379" };
export const redis = new Redis(connection.url, {
  maxRetriesPerRequest: 1,
  commandTimeout: 2500,
  lazyConnect: true,
});
redis.on("error", () => gauge.set({ kind: "redis" }, 0));
export async function throttle(id: string, q: number) {
  return Number(
    await redis.eval(
      `
 local k=KEYS[1]
 local t=redis.call('time')
 local now=t[1]*1000+math.floor(t[2]/1000)
 local rate=tonumber(ARGV[1])
 local data=redis.call('hmget',k,'tokens','last')
 local tokens=math.min(rate,(tonumber(data[1]) or rate)+math.max(0,now-(tonumber(data[2]) or now))*rate/1000)
 local wait=0
 if tokens>=1 then tokens=tokens-1 else wait=math.ceil((1-tokens)*1000/rate) end
 redis.call('hmset',k,'tokens',tokens,'last',now)
 redis.call('expire',k,5)
 return wait`,
      1,
      "bucket:" + id,
      q,
    ),
  );
}
export async function circuit(
  id: string,
  op: "enter" | "ok" | "fail",
  token = randomUUID() as string,
) {
  const result = String(
    await redis.eval(
      `
 local k=KEYS[1]
 local t=redis.call('time')
 local now=t[1]*1000+math.floor(t[2]/1000)
 local data=redis.call('hmget',k,'state','until','epoch','errors')
 local state=data[1] or 'CLOSED'
 local deadline=tonumber(data[2]) or 0
 local epoch=data[3]
 local function change(s,ms)
 redis.call('hmset',k,'state',s,'until',now+ms,'epoch',ARGV[3],'errors',0)
 end
 if ARGV[1]=='enter' then
 if not epoch then change('CLOSED',0) return ARGV[3] end
 if state=='CLOSED' then return epoch end
 if now<deadline then return '' end
 change('HALF_OPEN',tonumber(ARGV[6]))
 return 'probe:'..ARGV[3]
 end
 if epoch~=ARGV[2] or state=='OPEN' or (state=='HALF_OPEN' and now>=deadline) then return '' end
 if ARGV[1]=='ok' then
 if state=='HALF_OPEN' then change('CLOSED',0) return 'CLOSED' end
 redis.call('hset',k,'errors',0)
 elseif state=='HALF_OPEN' or redis.call('hincrby',k,'errors',1)>=tonumber(ARGV[4]) then
 change('OPEN',tonumber(ARGV[5])) return 'OPEN'
 end
 return ''`,
      1,
      "circuit:" + id,
      op,
      token,
      randomUUID(),
      setting("THRESHOLD", 5),
      setting("COOLDOWN_MS", 30000),
      setting("PROBE_MS", 30000),
    ),
  );
  if (result.startsWith("probe:")) {
    actions.inc({ kind: "HALF_OPEN" });
    return result.slice(6);
  }
  if (op !== "enter" && result) actions.inc({ kind: result });
  return result;
}
