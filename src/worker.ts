import { Queue, Worker } from "bullmq";
import { db, route, tx, setting } from "./db.ts";
import { circuit, connection, actions, latency, gauge } from "./control.ts";
import { open, post, policy, timeout, type Result } from "./security.ts";
export const queueName = "eventflow";
export const makeQueue = () =>
  new Queue(queueName, {
    connection: { ...connection, maxRetriesPerRequest: 1 },
  });
const lease = Math.max(setting("LEASE_MS", 30000), timeout * 2 + 5000);
const batch = setting("BATCH", 50);
export async function publish(q: Queue) {
  const available = setting("MAX_QUEUE", 10000) - (await q.count());
  if (available <= 0) return;
  const { rows } = await db.query(
    `with pick as (select id from outbox where available<=now() and (expires is null or expires<now()) order by available,id limit $1 for update skip locked)
 update outbox o set owner=gen_random_uuid(),expires=now()+interval '15 seconds' from pick where o.id=pick.id returning o.*`,
    [Math.min(batch, available)],
  );
  if (!rows.length) return;
  await q.addBulk(
    rows.map((r) => ({
      name: r.event ? "route" : "send",
      data: { id: r.id },
      opts: { jobId: r.id, removeOnComplete: true, removeOnFail: true },
    })),
  );
  await db.query(
    `update outbox o set published=published+1,available=now()+$2*interval '1 millisecond',owner=null,expires=null
     from unnest($1::uuid[], $3::uuid[]) as claimed(task, token)
     where o.id=claimed.task and o.owner=claimed.token`,
    [
      rows.map((r) => r.id),
      setting("RECHECK_MS", 15000),
      rows.map((r) => r.owner),
    ],
  );
  actions.inc(
    { kind: "republished" },
    rows.filter((r) => r.published > 0).length,
  );
}
export async function reconcile() {
  // Outbox rows survive publication. Repair missing rows, including retries.
  for (const [source, field, filter, due] of [
    ["events", "event", "routed is null", "created"],
    ["deliveries", "delivery", "finished is null", "coalesce(lease,due)"],
  ]) {
    const result = await db.query(
      `insert into outbox(id,${field},available) select id,id,${due} from ${source} s where ${filter} and not exists(select 1 from outbox o where o.id=s.id) limit $1 for update of s skip locked on conflict do nothing`,
      [batch],
    );
    actions.inc({ kind: "repaired" }, result.rowCount ?? 0);
  }
}
export async function claim(id: string) {
  return tx(async (c) => {
    const d = (
      await c.query(
        `select d.*,e.kind,e.payload,extract(epoch from (now()-d.started))*1000 as age from deliveries d join events e on e.id=d.event where d.id=$1 and finished is null and due<=now() and (lease is null or lease<now()) for update of d skip locked`,
        [id],
      )
    ).rows[0];
    if (!d) return;
    const ep = (
      await c.query("select * from endpoints where id=$1 for update", [
        d.endpoint,
      ])
    ).rows[0];
    if (d.token)
      await c.query(
        "update attempts set result='abandoned',finished=now() where token=$1",
        [d.token],
      );
    if (
      !ep.active ||
      d.age >= setting("MAX_AGE_MS", 86400000) ||
      d.tries >= ep.max_attempts
    ) {
      await c.query(
        "update deliveries set state=$2,finished=now(),token=null,lease=null where id=$1",
        [id, ep.active ? "DEAD" : "CANCELLED"],
      );
      if (ep.active)
        await c.query(
          "insert into dead_letters values($1,$2,'budget exhausted',now())",
          [id, d.cycle],
        );
      await c.query("delete from outbox where id=$1", [id]);
      return;
    }
    const {
      rows: [{ count }],
    } = await c.query(
      "select count(*) from deliveries where endpoint=$1 and state='PROCESSING' and lease>now()",
      [ep.id],
    );
    const permit =
      +count < setting("ENDPOINT_LIMIT", 4)
        ? await circuit(ep.id, "enter")
        : "";
    if (!permit) {
      await c.query(
        `update deliveries set state='RETRY_WAIT',token=null,lease=null,due=now()+interval '1 second' where id=$1`,
        [id],
      );
      await c.query(
        "update outbox set available=now()+interval '1 second',owner=null,expires=null where id=$1",
        [id],
      );
      return;
    }
    const {
      rows: [job],
    } = await c.query(
      `update deliveries set state='PROCESSING',token=gen_random_uuid(),lease=now()+$2*interval '1 millisecond',tries=tries+1 where id=$1 returning *`,
      [id, lease],
    );
    await c.query(
      "insert into attempts(token,delivery,cycle,n) values($1,$2,$3,$4)",
      [job.token, id, job.cycle, job.tries],
    );
    await c.query(
      "update outbox set available=$2,owner=null,expires=null where id=$1",
      [id, job.lease],
    );
    return {
      job,
      ep,
      permit,
      body: JSON.stringify({ id: d.event, type: d.kind, payload: d.payload }),
    };
  });
}
export async function finish(
  work: NonNullable<Awaited<ReturnType<typeof claim>>>,
  result: Result,
) {
  const { job, ep, permit } = work;
  const age = Date.now() - job.started.getTime();
  const { state, delay, transient } = policy(
    result,
    job.tries,
    ep.max_attempts,
    age,
    ep.retry,
  );
  const saved = await tx(async (c) => {
    const {
      rows: [row],
    } = await c.query(
      `update deliveries set state=$2,token=null,lease=null,due=now()+$3*interval '1 millisecond',finished=case when $2='RETRY_WAIT' then null else now() end where token=$1 and id=$4 and lease>clock_timestamp() returning due`,
      [job.token, state, delay, job.id],
    );
    if (!row) return false;
    await c.query(
      "update attempts set finished=now(),result=$2,status=$3 where token=$1",
      [job.token, result.reason, result.status],
    );
    if (state === "DEAD")
      await c.query(
        "insert into dead_letters(delivery,cycle,reason) values($1,$2,$3)",
        [job.id, job.cycle, result.reason],
      );
    if (state === "RETRY_WAIT")
      await c.query(
        "update outbox set available=$2,owner=null,expires=null where id=$1",
        [job.id, row.due],
      );
    else await c.query("delete from outbox where id=$1", [job.id]);
    return true;
  });
  if (saved) {
    actions.inc({ kind: state });
    if (state !== "RETRY_WAIT") latency.observe({ kind: "cycle" }, age / 1000);
    await circuit(ep.id, transient ? "fail" : "ok", permit);
  }
  return saved;
}
export async function deliver(id: string) {
  const work = await claim(id);
  if (!work) return;
  const { ep, body } = work;
  await finish(work, await post(ep.url, open(ep.secret, ep.id), id, body));
}
export function startWorker() {
  const q = makeQueue();
  const w = new Worker(
    queueName,
    async (j) => (j.name === "route" ? route(j.data.id) : deliver(j.data.id)),
    { connection, concurrency: setting("CONCURRENCY", 8) },
  );
  const error = (e: Error) => {
    actions.inc({ kind: "worker_error" });
    console.error(
      JSON.stringify({
        error: e.name,
        code: (e as NodeJS.ErrnoException).code,
      }),
    );
  };
  w.on("error", error);
  q.on("error", error);
  w.on("failed", (_, e) => error(e));
  let stopped = false,
    timer: NodeJS.Timeout,
    last = 0;
  async function tick() {
    let wait = setting("POLL_MS", 150);
    try {
      if (Date.now() - last > setting("REPAIR_MS", 30000)) {
        await reconcile();
        last = Date.now();
      }
      await publish(q);
      gauge.set({ kind: "worker" }, Number(w.isRunning()));
    } catch (e) {
      error(e as Error);
      wait = setting("BACKOFF_MS", 2000);
      gauge.set({ kind: "worker" }, 0);
    }
    if (!stopped) timer = setTimeout(tick, wait);
  }
  void tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await w.close();
    await q.close();
  };
}
