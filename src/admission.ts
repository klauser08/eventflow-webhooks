import { db, fail, setting } from "./db.ts";
import { actions, gauge, latency } from "./control.ts";

type Waiter = {
  accept: () => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
};

// Coalesce concurrent depth checks. Waiting here owns neither a SQL connection
// nor a lock. Only the caller's subsequent ingestion transaction can acknowledge.
export function admission(depth: () => Promise<number>) {
  const max = setting("MAX_QUEUE", 10000);
  const high = Math.min(max, setting("ADMISSION_HIGH", 1000));
  const limit = setting("ADMISSION_WAITERS", 256);
  const timeout = setting("ADMISSION_MS", 10000);
  const interval = setting("ADMISSION_POLL_MS", 50);
  const waiting = new Set<Waiter>();
  let sampling = false;
  let deferred = false;

  async function sample() {
    try {
      const queued = await depth();
      // Include ready work that has not reached Redis (e.g. a stalled publisher).
      // LIMIT bounds the count; future retries and leased rows don't consume it.
      const result = await db.query(
        "select count(*)::int as due from (select 1 from outbox where available<=now() limit $1) ready",
        [high],
      );
      let slots = high - Math.max(queued, result.rows[0].due);
      gauge.set({ kind: "admission_due_capped" }, result.rows[0].due);
      if (slots <= 0 && !deferred) {
        actions.inc({ kind: "admission_paused" });
        deferred = true;
      }
      if (slots > 0) deferred = false;
      for (const entry of waiting) {
        if (slots-- <= 0) break;
        waiting.delete(entry);
        clearTimeout(entry.timer);
        entry.accept();
      }
    } catch (error) {
      for (const entry of waiting) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      waiting.clear();
    } finally {
      gauge.set({ kind: "admission_waiting" }, waiting.size);
      if (waiting.size) setTimeout(run, interval);
      else sampling = false;
    }
  }

  function run() {
    if (!waiting.size) {
      sampling = false;
      return;
    }
    void sample();
  }

  return async function admit() {
    if (waiting.size >= limit) {
      actions.inc({ kind: "admission_full" });
      fail(503, "Admission waiters full");
    }
    const end = latency.startTimer({ kind: "admission" });
    try {
      await new Promise<void>((accept, reject) => {
        const entry: Waiter = {
          accept,
          reject,
          timer: setTimeout(() => {
            waiting.delete(entry);
            gauge.set({ kind: "admission_waiting" }, waiting.size);
            actions.inc({ kind: "admission_timeout" });
            reject(
              Object.assign(new Error("Admission deadline exceeded"), {
                public: true,
                statusCode: 503,
              }),
            );
          }, timeout),
        };
        waiting.add(entry);
        if (!sampling) {
          sampling = true;
          queueMicrotask(run);
        }
      });
    } finally {
      end();
    }
  };
}
