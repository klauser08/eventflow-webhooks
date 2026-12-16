import { createServer } from "node:http";
import { cpus, totalmem, release, platform } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { db, env, tenant, migrate, setting } from "../src/db.ts";
import { server } from "../src/api.ts";
import { actions, redis } from "../src/control.ts";
import { startWorker, makeQueue } from "../src/worker.ts";
if (
  env.MODE !== "test" ||
  !env.DATABASE_URL ||
  !env.REDIS_URL ||
  !env.MOCK_URL?.startsWith("http://127.0.0.1:")
)
  throw Error("Use dedicated test services");
const n = setting("N", 1000),
  workers = setting("WORKERS", 2),
  parallel = setting("CLIENTS", 20),
  targets = setting("TARGETS", 1),
  bytes = setting("BYTES", 256);
await migrate();
const durability = (
  await db.query(
    "select current_setting('fsync') as fsync,current_setting('synchronous_commit') as synchronous_commit,current_setting('full_page_writes') as full_page_writes",
  )
).rows[0];
if (Object.values(durability).some((v) => v !== "on"))
  throw Error("Require durable PostgreSQL settings");
const seen = new Set<string>(),
  accepted = new Set<string>();
const reasons: Record<string, number> = {};
const app = await server(),
  host = await app.listen({ port: 0, host: "127.0.0.1" }),
  q = makeQueue();
let received = 0,
  peak = 0;
const mock = createServer((req, res) => {
  req.resume();
  received++;
  seen.add(String(req.headers["webhook-id"]));
  res
    .writeHead(
      env.FAIL_EVERY && received % Number(env.FAIL_EVERY) === 0 ? 503 : 204,
    )
    .end();
});
await new Promise<void>((resolve) =>
  mock.listen(Number(new URL(env.MOCK_URL!).port), "127.0.0.1", resolve),
);
const tenants = await Promise.all(
  ["heavy", "light"].map((name) => tenant(name, 5000, n * 32 + 32)),
);
const payload = { type: "bench", payload: { data: "a".repeat(bytes) } };
async function send(index: number, path: string, data: object, i: number) {
  const r = await fetch(host + "/v1/" + path, {
    method: "POST",
    headers: {
      "x-api-key": tenants[index].apiKey,
      "idempotency-key": String(i),
      "content-type": "application/json",
    },
    body: JSON.stringify(data),
  });
  const result = (await r.json()) as { id?: string; error?: string };
  if (path === "events") {
    if (r.status === 202 && result.id) accepted.add(result.id);
    if (r.status !== 202) {
      const reason = result.error ?? "unknown";
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
  }
  return r.status;
}
for (let i = 0; i < targets; i++)
  for (const j of [0, 1])
    if (
      (await send(
        j,
        "endpoints",
        { url: env.MOCK_URL, types: [], max_attempts: 5 },
        i,
      )) !== 201
    )
      throw Error("endpoint setup");
const stops = Array.from({ length: workers }, () => startWorker());
const times: number[][] = [[], []],
  errors: Record<number, number> = {};
let next = 0;
const cpu = process.cpuUsage(),
  start = performance.now();
const sample = setInterval(async () => {
  peak = Math.max(peak, await q.count());
}, 200);
const progress = setInterval(
  () =>
    console.error(
      JSON.stringify({
        submitted: next,
        accepted: accepted.size,
        received,
        peak,
        errors,
      }),
    ),
  30000,
);
await Promise.all(
  Array.from({ length: parallel }, async () => {
    while (next < n) {
      const i = next++,
        j = Number(i % 10 === 0),
        t = performance.now();
      const status = await send(j, "events", payload, i);
      if (status === 202) times[j].push(performance.now() - t);
      else errors[status] = (errors[status] ?? 0) + 1;
    }
  }),
);
const elapsed = (performance.now() - start) / 1000;
const ids = tenants.map((x) => x.id);
while (performance.now() - start < setting("DRAIN_MS", 180000)) {
  const pending = await db.query(
    "select 1 from events where tenant=any($1) and routed is null union all select 1 from deliveries where tenant=any($1) and finished is null limit 1",
    [ids],
  );
  if (!pending.rowCount) break;
  await sleep(100);
}
clearInterval(sample);
clearInterval(progress);
const duration = (performance.now() - start) / 1000;
const { rows } = await db.query(
  `select t.name,count(distinct e.id) as events,count(d.id) as deliveries,count(*) filter(where d.state='SUCCEEDED') as success,percentile_cont(array[0.5,0.95,0.99]) within group(order by extract(epoch from d.finished-e.created)*1000) as terminal_ms from tenants t left join events e on t.id=e.tenant left join deliveries d on d.event=e.id where t.id=any($1) group by t.name order by t.name`,
  [ids],
);
const eventIds = (
  await db.query("select id,routed from events where tenant=any($1)", [ids])
).rows;
const deliveryIds = (
  await db.query("select id,state from deliveries where tenant=any($1)", [ids])
).rows;
const remaining = (await db.query("select count(*)::int as n from outbox"))
  .rows[0].n;
const missing = eventIds.filter((x) => !accepted.has(x.id) || !x.routed).length;
const undelivered = deliveryIds.filter(
  (x) => !seen.has(x.id) || x.state !== "SUCCEEDED",
).length;
const verified =
  eventIds.length === accepted.size &&
  accepted.size === times.flat().length &&
  deliveryIds.length === accepted.size * targets &&
  !missing &&
  !undelivered &&
  !remaining &&
  seen.size === deliveryIds.length;
console.log(
  JSON.stringify(
    {
      n,
      workers,
      parallel,
      targets,
      bytes,
      errors,
      reasons,
      durability,
      verified,
      admissionPauses:
        (await actions.get()).values.find(
          (x) => x.labels.kind === "admission_paused",
        )?.value ?? 0,
      accepted: accepted.size,
      uniqueReceived: seen.size,
      remaining,
      missing,
      undelivered,
      maxQueue: setting("MAX_QUEUE", 10000),
      endpointLimit: setting("ENDPOINT_LIMIT", 4),
      commit: env.GITHUB_SHA,
      run: env.GITHUB_RUN_ID,
      received,
      elapsed,
      duration,
      peakSampledQueue: peak,
      cpuMicroseconds: process.cpuUsage(cpu),
      rss: process.memoryUsage().rss,
      os: [
        platform(),
        release(),
        cpus()[0].model,
        cpus().length,
        totalmem(),
        process.version,
      ],
      acceptedPerSecond: times.flat().length / elapsed,
      acknowledgments: times.map((a) => {
        a.sort((a, b) => a - b);
        return {
          count: a.length,
          ms: [0.5, 0.95, 0.99].map((p) => a[Math.ceil(p * a.length) - 1]),
        };
      }),
      rows,
    },
    null,
    2,
  ),
);
for (const stop of stops) await stop();
await q.close();
await app.close();
mock.close();
redis.disconnect();
await db.end();
if (
  !verified ||
  (env.REQUIRE_ALL === "1" &&
    (accepted.size !== n || (!env.FAIL_EVERY && received !== n * targets)))
)
  process.exitCode = 1;
