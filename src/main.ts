import { db, env, rotateKey, migrate, tenant, setting } from "./db.ts";
import { redis } from "./control.ts";
import { server } from "./api.ts";
import { startWorker } from "./worker.ts";
const role = process.argv[2];
if (!env.DATABASE_URL) throw Error("DATABASE_URL required");
if (role === "migrate" || role === "tenant" || role === "rotate-key") {
  if (role === "migrate") await migrate();
  else if (role === "rotate-key") {
    if (!process.argv[3]) throw Error("Tenant UUID required");
    console.log(await rotateKey(process.argv[3], { operator: true }));
  } else
    console.log(
      await tenant(
        process.argv[3] || "Development",
        setting("QUOTA", 250),
        setting("CAPACITY", 20000),
      ),
    );
  await db.end();
  redis.disconnect();
} else {
  if (!["worker", "api"].includes(role))
    throw Error("Expected api, worker, tenant or migrate");
  const worker = role === "worker";
  const app = await server(worker);
  await app.listen({
    host: env.HOST ?? "127.0.0.1",
    port: setting("PORT", worker ? 9091 : 8080),
  });
  const stop = worker ? startWorker() : null;
  async function shutdown() {
    await stop?.();
    await app.close();
    redis.disconnect();
    await db.end();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
