import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdtemp, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import pg from "pg";
import { env, db, migrate, ingest, tenant, route, key } from "../src/db.ts";
import { seal, open } from "../src/security.ts";
import { randomUUID } from "node:crypto";
if (env.MODE !== "test" || !env.DATABASE_URL || !env.RESTORE_URL || !env.PG_BIN)
  throw Error("Dedicated test configuration required");
for (const uri of [env.DATABASE_URL, env.RESTORE_URL]) {
  const u = new URL(uri);
  if (!["localhost", "127.0.0.1"].includes(u.hostname) || u.password)
    throw Error(
      "Use disposable loopback databases with local PostgreSQL credentials",
    );
}
const restored = new pg.Pool({ connectionString: env.RESTORE_URL });
const dir = await mkdtemp(join(tmpdir(), "flow-backup-")),
  file = join(dir, "snapshot.dump");
function run(command, args) {
  const child = spawnSync(
    join(env.PG_BIN, command + (process.platform === "win32" ? ".exe" : "")),
    args,
    { windowsHide: true, stdio: "inherit" },
  );
  if (child.error) throw child.error;
  assert.equal(child.status, 0);
}
try {
  await migrate();
  assert.equal(
    (
      await restored.query(
        "select count(*) from pg_tables where schemaname='public'",
      )
    ).rows[0].count,
    "0",
  );
  const t = await tenant("Recovery drill"),
    secret = key(),
    ep = randomUUID();
  await db.query(
    "insert into endpoints(id,tenant,url,secret,types,max_attempts) values($1,$2,'https://example.invalid/hook',$3,'{}',3)",
    [ep, t.id, seal(secret, ep)],
  );
  const e = await ingest(t.id, "restore", "created", { order: 42 });
  await route(e.id);
  const pending = await ingest(t.id, "pending", "paid", { order: 42 });
  run("pg_dump", ["-Fc", "-f", file, env.DATABASE_URL]);
  run("pg_restore", [
    "--single-transaction",
    "--no-owner",
    "--no-privileges",
    "-d",
    env.RESTORE_URL,
    file,
  ]);
  const query = "select * from outbox order by id";
  assert.deepEqual(
    (await restored.query(query)).rows,
    (await db.query(query)).rows,
  );
  assert.equal(
    (
      await restored.query(
        "select count(*) from outbox where event=$1 or delivery in(select id from deliveries where event=$2)",
        [pending.id, e.id],
      )
    ).rows[0].count,
    "2",
  );
  assert.equal(
    open(
      (await restored.query("select secret from endpoints where id=$1", [ep]))
        .rows[0].secret,
      ep,
    ),
    secret,
  );
  console.log(
    "Restore passed. Both routing and delivery obligations survived. Signing key decrypts.",
  );
} finally {
  await restored.end();
  await db.end();
  await unlink(file).catch(() => {});
  await rmdir(dir);
}
