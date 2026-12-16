import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
export const env = process.env;
export function setting(k: string, d: number) {
  const n = Number(env[k] ?? d);
  if (!Number.isSafeInteger(n) || n < 1) throw Error(k);
  return n;
}
export const db = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: setting("POOL", 12),
  connectionTimeoutMillis: 3000,
  statement_timeout: 10000,
  idle_in_transaction_session_timeout: 15000,
});
db.on("error", () => console.error("database connection lost"));
// The pool handles idle disconnects. A client checked out between statements
// also emits "error" independently of the query promise.
db.on("connect", (client) => {
  client.on("error", () => console.error("database client disconnected"));
});

export async function migrate() {
  await tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(160271)");
    const migration = await drizzle(c).execute(
      sql`select to_regclass('public.migrations') as existing`,
    );
    if (!migration.rows[0].existing)
      await c.query(await readFile("migrations/001.sql", "utf8"));
    for (const version of [2, 3]) {
      if (
        !(await c.query("select 1 from migrations where version=$1", [version]))
          .rowCount
      )
        await c.query(
          await readFile(
            "migrations/" + String(version).padStart(3, "0") + ".sql",
            "utf8",
          ),
        );
    }
  });
}
export type Client = pg.PoolClient;
export async function tx<T>(f: (c: Client) => Promise<T>) {
  const c = await db.connect();
  let discard = false;
  try {
    await c.query("begin");
    const v = await f(c);
    await c.query("commit");
    return v;
  } catch (e) {
    try {
      await c.query("rollback");
    } catch {
      // Keep the original error and never return an unusable socket to the pool.
      discard = true;
    }
    throw e;
  } finally {
    c.release(discard);
  }
}
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object")
    return (
      "{" +
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => JSON.stringify(k) + ":" + canonical(x))
        .join(",") +
      "}"
    );
  return JSON.stringify(v);
}
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const key = () => randomBytes(32).toString("base64url");
export function fail(statusCode: number, message: string): never {
  throw Object.assign(Error(message), { statusCode, public: true });
}
export async function tenant(name: string, quota = 250, capacity = 20000) {
  return tx(async (c) => {
    const apiKey = key();
    const {
      rows: [{ id }],
    } = await c.query(
      "with u as (insert into users(name) values($1) returning id) insert into tenants(owner_id,name,quota,capacity) select id,$1,$2,$3 from u returning id",
      [name, quota, capacity],
    );
    const result = await c.query(
      "insert into api_keys(hash,tenant,expires_at) values($1,$2,now()+$3*interval '24 hours') returning expires_at",
      [hash(apiKey), id, keyLifetime()],
    );
    return { id, apiKey, expires_at: result.rows[0].expires_at };
  });
}
export async function lock(c: Client, t: string) {
  return (await c.query("select * from tenants where id=$1 for update", [t]))
    .rows[0];
}
export async function room(c: Client, t: string, limit: number, extra: number) {
  const {
    rows: [{ used }],
  } = await c.query(
    "select (select count(*) from deliveries where tenant=$1 and finished is null)+(select count(*) from events where tenant=$1 and routed is null)*32 as used",
    [t],
  );
  if (+used + extra > limit) fail(429, "Outstanding work limit");
}
export function ingest(t: string, ik: string, kind: string, payload: unknown) {
  const fp = hash(canonical([kind, payload]));
  return tx(async (c) => {
    const tenant = await lock(c, t);
    const old = (
      await c.query(
        "select id,fingerprint from events where tenant=$1 and ikey=$2",
        [t, ik],
      )
    ).rows[0];
    if (old) {
      if (old.fingerprint !== fp) fail(409, "Key conflict");
      return { id: old.id, duplicate: true };
    }
    await room(c, t, tenant.capacity, 32);
    const {
      rows: [{ id }],
    } = await c.query(
      "insert into events(tenant,ikey,fingerprint,kind,payload) values($1,$2,$3,$4,$5) returning id",
      [t, ik, fp, kind, JSON.stringify(payload)],
    );
    await c.query("insert into outbox(id,event) values($1,$1)", [id]);
    return { id, duplicate: false };
  });
}
export function route(id: string) {
  return tx(async (c) => {
    const event = (
      await c.query(
        "update events set routed=now() where id=$1 and routed is null returning *",
        [id],
      )
    ).rows[0];
    if (!event) return;
    await c.query(
      `with d as (insert into deliveries(tenant,event,endpoint)
 select tenant,$1,id from endpoints where tenant=$2 and active and (cardinality(types)=0 or $3=any(types))
 on conflict do nothing returning id) insert into outbox(id,delivery) select id,id from d`,
      [id, event.tenant, event.kind],
    );
    await c.query("delete from outbox where event=$1", [id]);
  });
}
export function replay(t: string, ik: string, ids: string[], event?: string) {
  return tx(async (c) => {
    const tenant = await lock(c, t);
    const fp = hash(canonical([ids.sort(), event ?? null]));
    const old = (
      await c.query("select * from replays where tenant=$1 and ikey=$2", [
        t,
        ik,
      ])
    ).rows[0];
    if (old) {
      if (old.fingerprint !== fp) fail(409, "Key conflict");
      return old.ids;
    }
    const { rows } = await c.query(
      `select id from deliveries where tenant=$1 and (id=any($2::uuid[]) or event=$3) and state in ('DEAD','SUCCEEDED') order by id limit 50 for update`,
      [t, ids, event],
    );
    const selected = rows.map((x) => x.id);
    if (!selected.length || (!event && selected.length !== ids.length))
      fail(409, "No eligible selection");
    await room(c, t, tenant.capacity, selected.length);
    await c.query(
      `with d as (update deliveries set cycle=cycle+1,tries=0,started=now(),finished=null,due=now(),state='PENDING' where id=any($1::uuid[]) returning id)
 insert into outbox(id,delivery) select id,id from d`,
      [selected],
    );
    await c.query("insert into replays values($1,$2,$3,$4)", [
      t,
      ik,
      fp,
      selected,
    ]);
    await c.query(
      "insert into audit(tenant,action,details) values($1,'replay',$2)",
      [t, JSON.stringify(selected)],
    );
    return selected;
  });
}

export function keyLifetime() {
  const days = setting("KEY_TTL_DAYS", 90);
  if (days > 365) throw Error("KEY_TTL_DAYS must be 1–365");
  return days;
}
export async function rotateKey(
  id: string,
  authorization: { current: string; days?: number } | { operator: true },
) {
  const max = keyLifetime();
  const operator = "operator" in authorization;
  const days = operator ? max : (authorization.days ?? max);
  if (!Number.isInteger(days) || days < 1 || days > max)
    fail(400, "Invalid key lifetime");
  return tx(async (c) => {
    const apiKey = key();
    const result = await c.query(
      `update api_keys set hash=$1,expires_at=clock_timestamp()+$2*interval '24 hours'
where tenant=$3 and ($4::boolean or (hash=$5 and (expires_at is null or expires_at>clock_timestamp()))) returning expires_at`,
      [
        hash(apiKey),
        days,
        id,
        operator,
        operator ? null : hash(authorization.current),
      ],
    );
    if (!result.rowCount) fail(401, "Invalid key");
    const expires_at = result.rows[0].expires_at;
    await c.query("insert into audit(tenant,action,details) values($1,$2,$3)", [
      id,
      operator ? "operator rotation" : "rotate",
      { expires_at },
    ]);
    return { apiKey, expires_at };
  });
}
