import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { db, env, tenant, migrate } from "../src/db.ts";
import { server } from "../src/api.ts";
import { redis } from "../src/control.ts";
if (env.MODE !== "test" || !env.DATABASE_URL || !env.REDIS_URL)
  throw Error("Dedicated test services required");
await migrate();
const app = await server();
const origin = await app.listen({ host: "127.0.0.1", port: 0 });
const web = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    "start",
    "-H",
    "127.0.0.1",
    "-p",
    "17841",
  ],
  { env: { ...env, API_ORIGIN: origin }, windowsHide: true, stdio: "inherit" },
);
try {
  const base = "http://127.0.0.1:17841";
  for (let i = 0; i < 60; i++) {
    if (
      await fetch(base).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await sleep(250);
  }
  assert.match(await (await fetch(base)).text(), /Delivery console/);
  const { apiKey } = await tenant("Smoke");
  const headers = { "x-api-key": apiKey };
  const result = await fetch(base + "/v1/tenant", { headers });
  assert.equal((await result.json()).name, "Smoke");
  const accepted = await fetch(base + "/v1/events", {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      "idempotency-key": "smoke",
    },
    body: JSON.stringify({ type: "smoke", payload: {} }),
  });
  assert.equal(accepted.status, 202);
  assert.equal(
    (await (await fetch(base + "/v1/events?offset=0", { headers })).json())[0]
      .id,
    (await accepted.json()).id,
  );
  const specification = await (await fetch(origin + "/docs/json")).json();
  assert(specification.paths["/v1/events"].post);
  const metrics = await (await fetch(origin + "/metrics")).text();
  assert(metrics.includes('flow_actions_total{kind="accepted"} 1'));
  console.log(
    "Console, tenant proxy, event submission, history, OpenAPI and metrics OK",
  );
} finally {
  web.kill();
  await app.close();
  redis.disconnect();
  await db.end();
}
