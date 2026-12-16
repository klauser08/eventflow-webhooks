import { test, expect, afterAll, beforeAll, afterEach } from "vitest";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  env,
  db,
  hash,
  migrate,
  tenant,
  rotateKey,
  route,
  tx,
  ingest,
} from "../src/db.ts";
import { server } from "../src/api.ts";
import { redis, circuit, throttle } from "../src/control.ts";
import { verify, post } from "../src/security.ts";
import {
  claim,
  finish,
  reconcile,
  publish,
  makeQueue,
  startWorker,
} from "../src/worker.ts";
if (
  env.MODE !== "test" ||
  !env.DATABASE_URL ||
  !env.REDIS_URL ||
  !env.MOCK_URL?.startsWith("http://127.0.0.1:")
)
  throw Error("Use isolated test environment");
Object.assign(env, {
  IDEMPOTENCY_CACHE: "1",
  POLL_MS: "25",
  RECHECK_MS: "200",
  BASE_MS: "100",
  THRESHOLD: "2",
  COOLDOWN_MS: "120",
  PROBE_MS: "200",
});
const app = await server(),
  q = makeQueue();
const stops: Array<() => Promise<void>> = [];
let secret = "",
  signed = false;
const codes: number[] = [];
const receiver = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  const h = req.headers;
  signed = verify(
    secret,
    String(h["webhook-id"]),
    String(h["webhook-timestamp"]),
    body,
    String(h["webhook-signature"]),
  );
  const code = codes.shift() ?? 204;
  if (!code) return;
  res.writeHead(code).end();
});
afterAll(async () => {
  receiver.closeAllConnections();
  receiver.close();
  await q.close();
  await app.close();
  redis.disconnect();
  await db.end();
});
test("single probe, stale result and abandoned probe", async () => {
  const id = randomUUID(),
    old = await circuit(id, "enter");
  await circuit(id, "fail", old);
  await circuit(id, "fail", old);
  await circuit(id, "ok", old);
  expect(await circuit(id, "enter")).toBe("");
  await sleep(150);
  const probes = (
    await Promise.all(Array.from({ length: 40 }, () => circuit(id, "enter")))
  ).filter(Boolean);
  expect(probes).toHaveLength(1);
  await sleep(230);
  const next = await circuit(id, "enter");
  expect(next).toBeTruthy();
  await circuit(id, "ok", probes[0]);
  expect(await circuit(id, "enter")).toBe("");
  expect(await circuit(id, "ok", next)).toBe("CLOSED");
  expect(await throttle(id, 1)).toBe(0);
  expect(await throttle(id, 1)).toBeGreaterThan(0);
});
test("burst waits before commit; stalled publication fails closed with bounded waiters", async () => {
  await Promise.all([migrate(), migrate()]);
  const t = await tenant("pressure");
  const old = { ...env };
  Object.assign(env, {
    MAX_QUEUE: "1",
    ADMISSION_WAITERS: "1",
    ADMISSION_MS: "750",
    ADMISSION_POLL_MS: "20",
  });
  const pressure = await server();
  const postEvent = (key: string) =>
    pressure
      .inject({
        method: "POST",
        url: "/v1/events",
        headers: { "x-api-key": t.apiKey, "idempotency-key": key },
        payload: { type: "pressure", payload: {} },
      })
      .then((r) => r);
  const count = async () =>
    Number(
      (await db.query("select count(*) from events where tenant=$1", [t.id]))
        .rows[0].count,
    );
  const blocker = await q.add("route", { id: randomUUID() });
  try {
    await pressure.ready();
    const pending = postEvent("burst");
    await sleep(100);
    expect(await count()).toBe(0);
    const full = await postEvent("excess");
    expect(full.statusCode).toBe(503);
    expect(full.json().error).toBe("Admission waiters full");
    expect(full.headers["retry-after"]).toBe("1");
    await blocker.remove();
    const accepted = await pending;
    expect(accepted.statusCode).toBe(202);
    expect(await count()).toBe(1);
    // Empty Redis, but a due SQL task with no publisher.
    const expired = await postEvent("stalled");
    expect(expired.statusCode).toBe(503);
    expect(expired.json().error).toBe("Admission deadline exceeded");
    expect(await count()).toBe(1);
    await route(accepted.json().id);
    const recovered = await postEvent("stalled");
    expect(recovered.statusCode).toBe(202);
    await route(recovered.json().id);
    expect(await count()).toBe(2);
  } finally {
    await pressure.close();
    for (const name of [
      "MAX_QUEUE",
      "ADMISSION_WAITERS",
      "ADMISSION_MS",
      "ADMISSION_POLL_MS",
    ]) {
      if (old[name] === undefined) delete env[name];
      else env[name] = old[name];
    }
  }
});
test("a lost transaction connection rolls back and the pool recovers", async () => {
  await migrate();
  const name = randomUUID();
  await expect(
    tx(async (client) => {
      const {
        rows: [session],
      } = await client.query(
        "insert into users(name) values($1) returning pg_backend_pid() as pid",
        [name],
      );
      // Only disconnect this test's own transaction, between statements.
      const closed = new Promise<void>((resolve) =>
        client.once("end", resolve),
      );
      await db.query("select pg_terminate_backend($1)", [session.pid]);
      await closed;
    }),
  ).rejects.toThrow();
  expect(
    (await db.query("select 1 from users where name=$1", [name])).rowCount,
  ).toBe(0);
});
let host: string;
beforeAll(async () => {
  await Promise.all([migrate(), migrate()]);
  await migrate();
  await new Promise<void>((resolve) =>
    receiver.listen(Number(new URL(env.MOCK_URL!).port), "127.0.0.1", resolve),
  );
  host = await app.listen({ port: 0, host: "127.0.0.1" });
});
const tenants: string[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  codes.length = 0;
  signed = false;
  secret = "";
  for (const id of tenants.splice(0)) {
    await tx(async (c) => {
      const deliveries = "select id from deliveries where tenant=$1";
      await c.query(
        "delete from outbox where event in (select id from events where tenant=$1) or delivery in (" +
          deliveries +
          ")",
        [id],
      );
      for (const table of ["attempts", "dead_letters"])
        await c.query(
          "delete from " + table + " where delivery in (" + deliveries + ")",
          [id],
        );
      await c.query("delete from deliveries where tenant=$1", [id]);
      await c.query("delete from events where tenant=$1", [id]);
    });
  }
});
async function fixture() {
  const t = await tenant("test", 1000),
    other = await tenant("other");
  async function api(path: string, data?: object, k = "key", token = t.apiKey) {
    const r = await fetch(host + "/v1/" + path, {
      method: data ? "POST" : "GET",
      headers: {
        "x-api-key": token,
        "idempotency-key": k,
        ...(data ? { "content-type": "application/json" } : {}),
      },
      body: JSON.stringify(data),
    });
    return {
      status: r.status,
      body: (await r.json()) as {
        id: string;
        apiKey: string;
        secret: string;
        duplicate: boolean;
        state: string;
        attempts: unknown[];
        ids: string[];
        length: number;
        0: { id: string; reason: string };
      },
    };
  }
  const edit = async (path: string, data?: object, token = t.apiKey) =>
    fetch(host + "/v1/" + path, {
      method: data ? "PUT" : "DELETE",
      headers: {
        "x-api-key": token,
        ...(data ? { "content-type": "application/json" } : {}),
      },
      body: JSON.stringify(data),
    });
  tenants.push(t.id, other.id);
  return { t, other, api, edit };
}
const ep = { url: env.MOCK_URL, types: ["order"], max_attempts: 3 };
const data = { type: "order", payload: { a: 1, b: 2 } };

async function routed() {
  const client = await fixture();
  const { api } = client;
  const created = await api("endpoints", {
    ...ep,
    retry: { mode: "fixed", base_ms: 150 },
  });
  expect(created.status).toBe(201);
  secret = created.body.secret;

  const {
    body: { id },
  } = await api("events", data);
  const abandoned = await db.connect();
  await abandoned.query("begin");
  await abandoned.query("update events set routed=now() where id=$1", [id]);
  abandoned.release(true);
  await Promise.all([route(id), route(id)]);
  const rows = (await api("deliveries")).body;
  expect(rows).toHaveLength(1);
  const d = rows[0].id;
  return { ...client, id, d, created };
}
test("endpoint validation, editing and tenant boundaries", async () => {
  const { api, edit, other } = await fixture();
  expect((await edit("tenant", { name: "New name" })).status).toBe(200);
  expect(
    (await api("endpoints", { ...ep, headers: { host: "test" } })).status,
  ).toBe(400);
  expect(
    (await api("endpoints", { ...ep, url: "https://127.0.0.1" })).status,
  ).toBe(400);
  expect(
    (await api("endpoints", { ...ep, retry: { mode: "fixed", base_ms: 0 } }))
      .status,
  ).toBe(400);
  const created = await api("endpoints", {
    ...ep,
    retry: { mode: "fixed", base_ms: 150 },
  });
  expect(created.status).toBe(201);
  secret = created.body.secret;
  expect(
    (await edit("endpoints/" + created.body.id, undefined, other.apiKey))
      .status,
  ).toBe(404);
  expect(
    (
      await edit("endpoints/" + created.body.id, {
        types: ["order"],
        max_attempts: 3,
      })
    ).status,
  ).toBe(200);
  expect(
    (await api("events", { type: "x", payload: { x: "x".repeat(65536) } }))
      .status,
  ).toBe(413);
  expect(JSON.stringify(await api("endpoints"))).not.toContain(secret);
  expect((await edit("endpoints/" + created.body.id)).status).toBe(200);
}, 45000);
test("concurrent ingestion deduplicates despite stale cache hints", async () => {
  const { t, other, api } = await fixture();
  const responses = await Promise.all(
    Array.from({ length: 100 }, () => api("events", data)),
  );
  expect(responses.every((x) => x.status === 202)).toBe(true);
  const id = responses[0].body.id;
  expect(new Set(responses.map((x) => x.body.id)).size).toBe(1);
  expect(responses.filter((x) => !x.body.duplicate)).toHaveLength(1);
  expect(
    (await db.query("select * from outbox where event=$1", [id])).rowCount,
  ).toBe(1);
  expect(
    (await db.query("select * from events where tenant=$1", [t.id])).rowCount,
  ).toBe(1);
  expect(
    (await api("events", { ...data, payload: { b: 2, a: 1 } })).body.id,
  ).toBe(id);
  const hint = "idem:" + t.id + ":" + hash("key");
  expect(await redis.get(hint)).toBe(id);
  await redis.set(hint, randomUUID());
  expect((await api("events", data)).body.id).toBe(id);
  await redis.del(hint);
  expect((await api("events", data)).body.id).toBe(id);
  expect((await api("events", { ...data, type: "changed" })).status).toBe(409);
  expect((await api("events/" + id, undefined, "k", other.apiKey)).status).toBe(
    404,
  );
}, 45000);
test("a rolled-back outbox deletion and lost queue job are recoverable", async () => {
  const { api } = await fixture();
  const {
    body: { id },
  } = await api("events", data);
  await expect(
    tx(async (c) => {
      await c.query("delete from outbox where event=$1", [id]);
      throw Error("fault");
    }),
  ).rejects.toThrow("fault");
  const unavailable = makeQueue();
  await unavailable.close();
  await expect(publish(unavailable)).rejects.toThrow();
  expect(
    (await db.query("select * from outbox where event=$1", [id])).rowCount,
  ).toBe(1);
  await db.query(
    "update outbox set expires=now()-interval '1 second',owner=gen_random_uuid() where id=$1",
    [id],
  );
  await publish(q);
  expect(await q.getJob(id)).toBeTruthy();
  await (await q.getJob(id))!.remove();
  await sleep(250);
  await publish(q);
  expect(await q.getJob(id)).toBeTruthy();
  await (await q.getJob(id))!.remove();
}, 45000);
test("delivery search respects tenant and literal filters", async () => {
  const { api, id, d, created, other } = await routed();
  const filter = "deliveries?q=ORD&state=PENDING&endpoint=" + created.body.id;
  expect((await api(filter)).body[0].id).toBe(d);
  expect((await api(filter, undefined, "k", other.apiKey)).body).toHaveLength(
    0,
  );
  for (const q of [id, d.slice(0, 8)])
    expect((await api("deliveries?q=" + q)).body).toHaveLength(1);
  for (const q of ["q=%25", "state=DEAD", "endpoint=" + randomUUID()])
    expect((await api("deliveries?" + q)).body).toHaveLength(0);
  expect((await api("deliveries?state=INVALID")).status).toBe(400);
  expect(
    (await api("deliveries/" + d, undefined, "k", other.apiKey)).status,
  ).toBe(404);
}, 45000);
test("expired leases fence stale results and reconciliation repairs retries", async () => {
  const { api, d } = await routed();
  const work = (await Promise.all([claim(d), claim(d)])).filter(Boolean);
  expect(work).toHaveLength(1);
  expect(work[0]?.ep.retry).toEqual({ mode: "fixed", base_ms: 150 });
  await db.query(
    "update deliveries set lease=now()-interval '1 second' where id=$1",
    [d],
  );
  expect(await finish(work[0]!, { status: 204, reason: "late" })).toBe(false);
  const retry = await claim(d);
  await finish(retry!, { reason: "HTTP 429", status: 429, after: "1" });
  expect((await api("deliveries/" + d)).body.state).toBe("RETRY_WAIT");
  await db.query("delete from outbox where id=$1", [d]);
  await reconcile();
  expect(
    (await db.query("select * from outbox where id=$1", [d])).rowCount,
  ).toBe(1);
}, 45000);
test("tenant capacity includes unrouted work", async () => {
  const limited = await tenant("small", 100, 32);
  tenants.push(limited.id);
  await ingest(limited.id, "one", "order", {});
  await expect(ingest(limited.id, "two", "order", {})).rejects.toMatchObject({
    statusCode: 429,
  });
}, 45000);
test("signed delivery exhausts retries and replay preserves the attempt history", async () => {
  const { api, d, other } = await routed();
  codes.push(503, 503, 503);
  stops.push(startWorker(), startWorker());
  async function wait(state: string) {
    for (let i = 0; i < 150; i++) {
      const x = (await api("deliveries/" + d)).body;
      if (x.state === state) return x;
      await sleep(100);
    }
    throw Error("Missing " + state);
  }
  expect((await wait("DEAD")).attempts).toHaveLength(3);
  expect(signed).toBe(true);
  expect((await api("deliveries?state=DEAD")).body[0].reason).toBe("HTTP 503");
  expect((await api("replays", { ids: [d] }, "r", other.apiKey)).status).toBe(
    409,
  );
  codes.push(503, 204);
  for (let i = 0; i < 2; i++)
    expect((await api("replays", { ids: [d] }, "r")).body.ids).toEqual([d]);
  expect((await wait("SUCCEEDED")).attempts).toHaveLength(5);
  const metrics = await (await fetch(host + "/metrics")).text();
  expect(metrics).toContain("flow_actions_total");
  expect(metrics).toContain('flow_seconds_count{kind="ack"}');
  expect(metrics).toContain('flow_seconds_count{kind="cycle"}');
  expect((await fetch(host + "/docs/json")).status).toBe(200);
}, 45000);
test("routing handles no subscribers and multiple matching endpoints", async () => {
  const { api, t } = await fixture();
  await api("endpoints", ep);
  const empty = await ingest(t.id, "empty", "other", {});
  await route(empty.id);
  expect((await api("deliveries?event=" + empty.id)).body).toHaveLength(0);
  expect((await api("audit")).body.length).toBeGreaterThan(0);
  await api("endpoints", ep);
  const multi = await ingest(t.id, "multi", "order", {});
  await Promise.all([route(multi.id), route(multi.id)]);
  expect((await api("deliveries?event=" + multi.id)).body).toHaveLength(2);
}, 45000);
test("expired keys cannot self-rotate and operator recovery is audited", async () => {
  const { api, t } = await fixture();
  expect((await api("rotate", {}, "k", "invalid")).status).toBe(401);
  expect((await api("rotate", { days: 0 })).status).toBe(400);
  const rotated = await api("rotate", { days: 1 });
  expect((await api("tenant")).status).toBe(401);
  expect(
    (await api("tenant", undefined, "k", rotated.body.apiKey)).status,
  ).toBe(200);
  const info = await db.query(
    "select extract(epoch from expires_at-now())::int as seconds from api_keys where tenant=$1",
    [t.id],
  );
  expect(info.rows[0].seconds).toBeGreaterThan(86300);
  expect(info.rows[0].seconds).toBeLessThanOrEqual(86400);
  await db.query("update api_keys set expires_at=now() where tenant=$1", [
    t.id,
  ]);
  expect(
    (await api("tenant", undefined, "k", rotated.body.apiKey)).status,
  ).toBe(401);
  await expect(
    rotateKey(t.id, { current: rotated.body.apiKey }),
  ).rejects.toMatchObject({ statusCode: 401 });
  const replacement = await rotateKey(t.id, { operator: true });
  expect((await api("tenant", undefined, "k", replacement.apiKey)).status).toBe(
    200,
  );
  expect(
    JSON.stringify(
      (await api("audit", undefined, "k", replacement.apiKey)).body,
    ),
  ).not.toContain(replacement.apiKey);
}, 45000);
test("a stalled receiver times out", async () => {
  secret = randomUUID();
  codes.push(0);
  expect((await post(env.MOCK_URL!, secret, "id", "{}")).reason).toBe(
    "timeout",
  );
}, 45000);
