// Dedicated PostgreSQL test database required. Only child processes started here are killed.
import { Redis } from "ioredis";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { db, env, migrate, tenant } from "../src/db.ts";
if (
  env.MODE !== "test" ||
  !env.DATABASE_URL ||
  !env.REDIS_BIN ||
  !env.MASTER_KEY
)
  throw Error("Dedicated test configuration required");
const dir = await mkdtemp(join(tmpdir(), "flow-redis-"));
const children = new Set<ChildProcess>();
function launch(
  cmd: string,
  args: string[],
  extra: Partial<NodeJS.ProcessEnv> = {},
) {
  const p = spawn(cmd, args, {
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...env,
      REDIS_URL: "redis://127.0.0.1:17632",
      MOCK_URL: "http://127.0.0.1:17633/hook",
      POLL_MS: "40",
      TIMEOUT_MS: "1000",
      LEASE_MS: "7500",
      RECHECK_MS: "300",
      ...extra,
    },
  });
  children.add(p);
  p.once("exit", () => children.delete(p));
  return p;
}
async function stop(p: ChildProcess) {
  if (!children.has(p)) return;
  const done = once(p, "exit");
  p.kill("SIGKILL");
  await done;
}
async function wait(check: () => Promise<boolean>, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw Error("Deadline exceeded");
}
async function cache() {
  const p = launch(env.REDIS_BIN!, [
    "--dir",
    dir,
    "--bind",
    "127.0.0.1",
    "--port",
    "17632",
    "--appendonly",
    "no",
    "--save",
    "",
  ]);
  await sleep(800);
  assert(children.has(p), "Redis failed to launch");
  return p;
}
const seen: string[] = [];
const receiver = createServer((req, res) => {
  seen.push(String(req.headers["webhook-id"]));
  req.resume();
  if (seen.length > 1) res.writeHead(204).end();
});
const api = "http://127.0.0.1:17630";
const healthy = async () =>
  fetch(api + "/health").then(
    (r) => r.ok,
    () => false,
  );
const worker = (port = "17631") =>
  launch(process.execPath, ["src/main.ts", "worker"], { PORT: port });
try {
  await migrate();
  receiver.listen(17633, "127.0.0.1");
  await once(receiver, "listening");
  const { apiKey } = await tenant("fault injection");
  const r = await cache();
  const bad = launch(process.execPath, ["src/main.ts", "api"], {
    PORT: "17630",
    DATABASE_URL: "postgres://127.0.0.1:1/unavailable",
  });
  await wait(async () =>
    fetch(api + "/health").then(
      (x) => x.status === 503,
      () => false,
    ),
  );
  const send = (path: string, body: object, key = "crash") =>
    fetch(api + "/v1/" + path, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
    });
  assert.equal((await send("events", { type: "x", payload: {} })).status, 503);
  await stop(bad);
  const a = launch(process.execPath, ["src/main.ts", "api"], { PORT: "17630" });
  await wait(healthy);
  assert.equal(
    (
      await send("endpoints", {
        url: "http://127.0.0.1:17633/hook",
        types: [],
        max_attempts: 4,
      })
    ).status,
    201,
  );
  const response = await send("events", { type: "x", payload: {} });
  assert.equal(response.status, 202);
  const { id } = (await response.json()) as { id: string };
  await stop(a);
  // Stall the real router after stamping the event but before writing
  // deliveries. Only the isolated drill database may be used here.
  async function blockedProcess(
    table: "deliveries" | "outbox",
    source: string,
    beforeRelease?: () => Promise<void>,
  ) {
    const c = await db.connect();
    const tag = "flow-" + table + "-" + process.pid;
    try {
      await c.query("begin");
      await c.query("lock table " + table + " in access exclusive mode");
      const child = launch(
        process.execPath,
        ["--input-type=module", "-e", source],
        { EVENT: id, PGAPPNAME: tag },
      );
      await wait(
        async () =>
          !!(
            await db.query(
              "select 1 from pg_stat_activity where application_name=$1 and wait_event_type='Lock'",
              [tag],
            )
          ).rowCount,
        8500,
      );
      if (beforeRelease) await beforeRelease();
      else await stop(child);
      return child;
    } finally {
      await c.query("rollback");
      c.release();
    }
  }
  await blockedProcess(
    "deliveries",
    "import {route} from './src/db.ts';await route(process.env.EVENT)",
  );
  assert.equal(
    (await db.query("select routed from events where id=$1", [id])).rows[0]
      .routed,
    null,
  );
  assert.equal(
    (await db.query("select 1 from deliveries where event=$1", [id])).rowCount,
    0,
  );
  // Pause this child Redis after the depth check, then allow the durable
  // publisher claim through. Kill the process while queue I/O is blocked.
  const publisher = await blockedProcess(
    "outbox",
    "import {publish,makeQueue} from './src/worker.ts';await publish(makeQueue())",
    async () => {
      const control = new Redis("redis://127.0.0.1:17632");
      try {
        await control.call("CLIENT", "PAUSE", "3000");
      } finally {
        control.disconnect();
      }
    },
  );
  await wait(
    async () =>
      !!(
        await db.query(
          "select 1 from outbox where event=$1 and owner is not null",
          [id],
        )
      ).rowCount,
  );
  await stop(publisher);
  const w = worker();
  await wait(async () => seen.length === 1, 30000);
  await stop(w);
  await stop(r);
  const start = performance.now();
  const fresh = await cache();
  const replacement = worker();
  await wait(
    async () =>
      !!(
        await db.query(
          "select 1 from deliveries where event=$1 and state='SUCCEEDED'",
          [id],
        )
      ).rowCount,
  );
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  const { rows } = await db.query(
    "select a.result from attempts a join deliveries d on a.delivery=d.id where d.event=$1 order by a.n",
    [id],
  );
  assert.deepEqual(
    rows.map((x) => x.result),
    ["abandoned", "HTTP 204"],
  );
  const recoveryMs = performance.now() - start;
  await stop(replacement);
  // Leave committed events behind with no worker, then simulate a partial
  // outbox loss and replace the queue. Reconcile must race safely on both workers.
  const producer = launch(process.execPath, ["src/main.ts", "api"], {
    PORT: "17630",
  });
  await wait(healthy);
  const batch = await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const res = await send(
        "events",
        { type: "batch", payload: { i } },
        "batch-" + i,
      );
      assert.equal(res.status, 202);
      return ((await res.json()) as { id: string }).id;
    }),
  );
  assert.equal(new Set(batch).size, 20);
  await stop(producer);
  await stop(fresh);
  const lost = await db.query(
    "delete from outbox where event=any($1::uuid[])",
    [batch.slice(0, 10)],
  );
  assert.equal(lost.rowCount, 10);
  await cache();
  const first = worker(),
    second = worker("17634");
  await wait(
    async () =>
      (
        await db.query(
          "select 1 from deliveries where event=any($1::uuid[]) and state='SUCCEEDED'",
          [batch],
        )
      ).rowCount === batch.length,
    45000,
  );
  await stop(first);
  await stop(second);
  const recovered = await db.query(
    "select id,event from deliveries where event=any($1::uuid[])",
    [batch],
  );
  assert.deepEqual(new Set(recovered.rows.map((x) => x.event)), new Set(batch));
  assert.equal(recovered.rowCount, batch.length);
  assert.deepEqual(
    new Set(seen.slice(2)),
    new Set(recovered.rows.map((x) => x.id)),
  );
  assert.equal(seen.length, batch.length + 2);
  assert.equal(
    (
      await db.query(
        "select 1 from outbox where event=any($1::uuid[]) or delivery=any($2::uuid[])",
        [batch, recovered.rows.map((x) => x.id)],
      )
    ).rowCount,
    0,
  );
  console.log(
    JSON.stringify({
      recoveryMs,
      batch: {
        accepted: batch.length,
        removed: lost.rowCount,
        recovered: recovered.rowCount,
      },
      requests: seen.slice(0, 2).length,
      logicalDeliveries: new Set(seen.slice(0, 2)).size,
      attempts: rows,
    }),
  );
} finally {
  for (const child of children) await stop(child);
  receiver.closeAllConnections();
  receiver.close();
  await db.end();
}
