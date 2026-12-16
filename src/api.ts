import Fastify, { LogController, type FastifyError } from "fastify";
import swagger from "@fastify/swagger";
import ui from "@fastify/swagger-ui";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  db,
  env,
  hash,
  canonical,
  key,
  fail,
  lock,
  tx,
  ingest,
  replay,
} from "./db.ts";
import { target, seal, master } from "./security.ts";
import {
  redis,
  actions,
  gauge,
  latency,
  register,
  throttle,
} from "./control.ts";
import { makeQueue } from "./worker.ts";
import { admission } from "./admission.ts";
declare module "fastify" {
  interface FastifyRequest {
    tenant: string;
  }
}
const text = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w.-]+$/);
const endpoint = z.strictObject({
  url: z.string().url().max(2048),
  types: z.array(text).max(64),
  retry: z
    .strictObject({
      mode: z.enum(["fixed", "exponential"]),
      base_ms: z.number().int().min(100).max(60000),
    })
    .nullable()
    .optional(),
  max_attempts: z.number().int().min(1).max(20),
});
const event = z.strictObject({
  type: text,
  payload: z.record(z.string(), z.unknown()),
});
const replayBody = z.union([
  z.strictObject({ ids: z.array(z.uuid()).min(1).max(50) }),
  z.strictObject({ event: z.uuid() }),
]);
function schema(body: z.ZodType) {
  const { $schema, ...s } = z.toJSONSchema(body, { target: "draft-7" });
  return { body: s };
}
const params = (p: unknown) => z.object({ id: z.uuid() }).parse(p).id;
const page = z.object({
  offset: z.coerce.number().int().min(0).max(10000000).default(0),
  state: z
    .enum([
      "PENDING",
      "PROCESSING",
      "RETRY_WAIT",
      "SUCCEEDED",
      "DEAD",
      "CANCELLED",
    ])
    .optional(),
  endpoint: z.uuid().optional(),
  q: z.string().trim().max(128).optional(),
  event: z.uuid().optional(),
});
const ik = (h: unknown) =>
  text.parse((h as Record<string, string>)["idempotency-key"]);
export async function server(worker = false) {
  master();
  const app = Fastify({
    bodyLimit: 65536,
    logger: env.LOG === "1",
    logController: new LogController({ disableRequestLogging: true }),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const q = makeQueue();
  const admit = admission(() => q.count());
  q.on("error", () => gauge.set({ kind: "redis" }, 0));
  app.addHook("onClose", async () => {
    await q.close();
  });
  app.setErrorHandler((error, _, reply) => {
    const err = error as FastifyError & { public?: boolean };
    const status = err.public
      ? (err.statusCode ?? 500)
      : err.statusCode === 413
        ? 413
        : err instanceof z.ZodError || err.validation || err.statusCode === 400
          ? 400
          : 503;
    if (status === 429 || status === 503) {
      if (!reply.hasHeader("retry-after")) reply.header("retry-after", "1");
    }
    if (status === 503)
      app.log.error({ code: err.code, name: err.name }, "dependency error");
    reply.code(status).send({
      error: err.public
        ? err.message
        : status === 503
          ? "Service unavailable"
          : "Invalid request",
    });
  });
  app.addHook("onResponse", async (req, rep) => {
    if (
      req.method === "POST" &&
      req.routeOptions.url === "/v1/events" &&
      rep.statusCode === 202
    )
      latency.observe({ kind: "ack" }, rep.elapsedTime / 1000);
    latency.observe({ kind: "api" }, rep.elapsedTime / 1000);
    app.log.info({
      route: req.routeOptions.url,
      status: rep.statusCode,
      ms: rep.elapsedTime,
    });
  });
  async function ready() {
    const [pg, r] = await Promise.allSettled([
      db.query("select 1"),
      redis.ping(),
    ]);
    gauge.set({ kind: "postgres" }, Number(pg.status === "fulfilled"));
    gauge.set({ kind: "redis" }, Number(r.status === "fulfilled"));
    return pg.status === "fulfilled" && r.status === "fulfilled";
  }
  app.get("/health", async (_, res) => {
    const ok = await ready();
    return res.code(ok ? 200 : 503).send({ ok });
  });
  app.get("/metrics", async (_, rep) => {
    if (await ready()) {
      const {
        rows: [stats],
      } = await db.query(
        `select count(*) pending,coalesce(extract(epoch from now()-min(available) filter(where available<now())),0) oldest_due_seconds,(select count(*) from deliveries where state='DEAD') dead,(select coalesce(avg(extract(epoch from finished-created)),0) from (select finished,created from deliveries join events on events.id=deliveries.event where state='SUCCEEDED' and cycle=0 order by finished desc limit 1000) recent) mean_e2e_seconds from outbox`,
      );
      for (const [kind, v] of Object.entries(stats))
        gauge.set({ kind }, Number(v));
      gauge.set({ kind: "queue" }, await q.count());
    }
    return rep.type(register.contentType).send(await register.metrics());
  });
  if (worker) return app;
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "EventFlow", version: "1" },
      components: {
        securitySchemes: {
          key: { type: "apiKey", in: "header", name: "x-api-key" },
        },
      },
      security: [{ key: [] }],
    },
  });
  await app.register(ui, { routePrefix: "/docs" });
  await app.register(
    async (a) => {
      a.decorateRequest("tenant", "");
      a.addHook("onRequest", async (req, res) => {
        const k = req.headers["x-api-key"];
        if (typeof k !== "string") fail(401, "Invalid key");
        const {
          rows: [t],
        } = await db.query(
          "select t.id,t.quota from tenants t join api_keys k on t.id=k.tenant where k.hash=$1",
          [hash(k)],
        );
        if (!t) fail(401, "Invalid key");
        req.tenant = t.id;
        const ms = await throttle(t.id, t.quota);
        if (ms) {
          res.header("retry-after", Math.ceil(ms / 1000));
          fail(429, "Rate limited");
        }
        res.header("cache-control", "no-store");
      });
      a.get(
        "/tenant",
        async (r) =>
          (
            await db.query(
              "select id,name,quota,capacity from tenants where id=$1",
              [r.tenant],
            )
          ).rows[0],
      );
      const profile = z.strictObject({
        name: z.string().trim().min(1).max(80),
      });
      a.put("/tenant", { schema: schema(profile) }, async (r) =>
        tx(async (c) => {
          const { name } = profile.parse(r.body);
          const updated = await c.query(
            "update tenants set name=$1 where id=$2 returning id,name,quota,capacity",
            [name, r.tenant],
          );
          await c.query(
            "insert into audit(tenant,action) values($1,'rename')",
            [r.tenant],
          );
          return updated.rows[0];
        }),
      );
      a.get(
        "/audit",
        async (r) =>
          (
            await db.query(
              "select action,created,details from audit where tenant=$1 order by created desc limit 50 offset $2",
              [r.tenant, page.parse(r.query).offset],
            )
          ).rows,
      );
      a.post("/rotate", async (r) =>
        tx(async (c) => {
          const apiKey = key();
          const changed = await c.query(
            "update api_keys set hash=$1 where tenant=$2 and hash=$3",
            [hash(apiKey), r.tenant, hash(String(r.headers["x-api-key"]))],
          );
          if (!changed.rowCount) fail(401, "Revoked");
          await c.query(
            "insert into audit(tenant,action) values($1,'rotate')",
            [r.tenant],
          );
          return { apiKey };
        }),
      );
      a.get("/endpoints", async (r) => {
        const { rows } = await db.query(
          "select e.id,url,types,max_attempts,retry,(select d.state from deliveries d where d.endpoint=e.id order by d.started desc limit 1) as latest from endpoints e where tenant=$1 and active order by e.id",
          [r.tenant],
        );
        return Promise.all(
          rows.map(async (e) => ({
            ...e,
            circuit: (await redis.hget("circuit:" + e.id, "state")) ?? "CLOSED",
          })),
        );
      });
      a.post("/endpoints", { schema: schema(endpoint) }, async (r, res) => {
        const e = endpoint.parse(r.body);
        await target(e.url).catch(() =>
          fail(400, "Unsafe or unresolved destination"),
        );
        const id = randomUUID(),
          secret = key();
        await tx(async (c) => {
          await lock(c, r.tenant);
          if (
            +(
              await c.query(
                "select count(*) from endpoints where tenant=$1 and active",
                [r.tenant],
              )
            ).rows[0].count >= 32
          )
            fail(409, "Endpoint limit");
          await c.query(
            "insert into endpoints(id,tenant,url,types,max_attempts,secret,retry) values($1,$2,$3,$4,$5,$6,$7)",
            [
              id,
              r.tenant,
              e.url,
              e.types,
              e.max_attempts,
              seal(secret, id),
              e.retry,
            ],
          );
          await c.query(
            "insert into audit(tenant,action,details) values($1,'create endpoint',$2)",
            [r.tenant, JSON.stringify({ id })],
          );
        });
        return res.code(201).send({ id, secret });
      });
      const edit = endpoint.omit({ url: true });
      a.put("/endpoints/:id", { schema: schema(edit) }, async (r) =>
        tx(async (c) => {
          const e = edit.parse(r.body);
          if (
            !(
              await c.query(
                "update endpoints set types=$3,max_attempts=$4,retry=case when $5 then $6::jsonb else retry end where tenant=$1 and id=$2 and active",
                [
                  r.tenant,
                  params(r.params),
                  e.types,
                  e.max_attempts,
                  e.retry !== undefined,
                  e.retry,
                ],
              )
            ).rowCount
          )
            fail(404, "Missing endpoint");
          await c.query(
            "insert into audit(tenant,action,details) values($1,'edit endpoint',$2)",
            [r.tenant, JSON.stringify({ id: params(r.params) })],
          );
          return { ok: true };
        }),
      );
      a.delete("/endpoints/:id", async (r) =>
        tx(async (c) => {
          if (
            !(
              await c.query(
                "update endpoints set active=false where tenant=$1 and id=$2 and active",
                [r.tenant, params(r.params)],
              )
            ).rowCount
          )
            fail(404, "Missing endpoint");
          await c.query(
            "insert into audit(tenant,action,details) values($1,'disable endpoint',$2)",
            [r.tenant, JSON.stringify({ id: params(r.params) })],
          );
          return { ok: true };
        }),
      );
      const headers = {
        type: "object",
        required: ["idempotency-key"],
        properties: { "idempotency-key": { type: "string" } },
      };
      a.post(
        "/events",
        { schema: { ...schema(event), headers } },
        async (r, res) => {
          const e = event.parse(r.body);
          const requestKey = ik(r.headers);
          // Only a hint. A rolled-back restore or an evicted/stale cache must
          // never turn into a false acknowledgement.
          const hint =
            env.IDEMPOTENCY_CACHE === "1"
              ? "idem:" + r.tenant + ":" + hash(requestKey)
              : null;
          const cached = hint ? await redis.get(hint).catch(() => null) : null;
          if (cached && z.uuid().safeParse(cached).success) {
            const existing = (
              await db.query(
                "select fingerprint from events where id=$1 and tenant=$2 and ikey=$3",
                [cached, r.tenant, requestKey],
              )
            ).rows[0];
            if (existing) {
              if (existing.fingerprint !== hash(canonical([e.type, e.payload])))
                fail(409, "Key conflict");
              actions.inc({ kind: "duplicate" });
              actions.inc({ kind: "cache_hit" });
              return res.code(202).send({ id: cached, duplicate: true });
            }
          }
          await admit();
          const value = await ingest(r.tenant, requestKey, e.type, e.payload);
          if (hint)
            await redis.set(hint, value.id, "EX", 3600).catch(() => undefined);
          actions.inc({ kind: value.duplicate ? "duplicate" : "accepted" });
          return res.code(202).send(value);
        },
      );
      a.get(
        "/events",
        async (r) =>
          (
            await db.query(
              "select id,kind,created,routed from events where tenant=$1 order by created desc,id limit 50 offset $2",
              [r.tenant, page.parse(r.query).offset],
            )
          ).rows,
      );
      a.get(
        "/events/:id",
        async (r) =>
          (
            await db.query(
              "select id,kind,payload,created,routed from events where tenant=$1 and id=$2",
              [r.tenant, params(r.params)],
            )
          ).rows[0] ?? fail(404, "Missing event"),
      );
      a.get("/deliveries", async (r) => {
        const p = page.parse(r.query);
        return (
          await db.query(
            `select d.id,event,endpoint,state,d.tries,d.cycle,d.started,d.due,d.finished,l.reason from deliveries d join events ev on ev.id=d.event left join dead_letters l on l.delivery=d.id and l.cycle=d.cycle where d.tenant=$1 and ($2::text is null or state=$2) and ($3::uuid is null or event=$3) and ($5::uuid is null or d.endpoint=$5)
and ($6::text is null or strpos(lower(ev.kind),lower($6))>0 or strpos(d.id::text,lower($6))>0 or strpos(d.event::text,lower($6))>0)
order by started desc,d.id limit 50 offset $4`,
            [r.tenant, p.state, p.event, p.offset, p.endpoint, p.q],
          )
        ).rows;
      });
      a.get("/deliveries/:id", async (r) => {
        const id = params(r.params);
        const d =
          (
            await db.query(
              "select id,event,endpoint,state,tries,cycle,started,due,finished from deliveries where tenant=$1 and id=$2",
              [r.tenant, id],
            )
          ).rows[0] ?? fail(404, "Missing delivery");
        return {
          ...d,
          attempts: (
            await db.query(
              "select cycle,n,started,finished,result,status from attempts where delivery=$1 order by cycle desc,n desc limit 50 offset $2",
              [id, page.parse(r.query).offset],
            )
          ).rows,
        };
      });
      a.post(
        "/replays",
        { schema: { ...schema(replayBody), headers } },
        async (r) => {
          const b = replayBody.parse(r.body);
          return {
            ids: await replay(
              r.tenant,
              ik(r.headers),
              "ids" in b ? b.ids : [],
              "event" in b ? b.event : undefined,
            ),
          };
        },
      );
      a.get(
        "/stats",
        async (r) =>
          (
            await db.query(
              "select state,count(*)::int as total from deliveries where tenant=$1 group by state",
              [r.tenant],
            )
          ).rows,
      );
    },
    { prefix: "/v1" },
  );
  return app;
}
