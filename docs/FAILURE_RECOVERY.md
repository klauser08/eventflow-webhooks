# Recovery runbook

| Incident | Expected behavior and operator check |
|---|---|
| Lost API response | Repeat the same request and key. Confirm the original ID |
| PostgreSQL inaccessible | 503 on dependent operations. Restore the database before retrying |
| Redis down | Admission can fail or stall. Restore Redis, confirm health and observe the outbox drain |
| Publisher death | A different poller takes expired claims after 15 seconds. Check oldest due work |
| Fan-out interruption | The SQL transaction rolls back. Routing resumes from the event outbox |
| Lost jobs | Unfinished work retains its row. Pollers reissue due jobs and reconciliation inserts missing rows |
| Worker dies after HTTP | The lease expires. A replacement marks the old attempt abandoned and retries if budget remains |
| Temporary failure | Network failures, 408, 425, 429 and 5xx schedule full-jitter retries. Bounded Retry-After is a delay floor |
| Permanent response | Inspect DEAD deliveries, fix the receiver and replay an explicit selection |
| Probe owner disappears | A fresh token can claim the next probe after PROBE_MS. Late results are ignored |
| Disabled destination | Future claims cancel. An already-sent request cannot be recalled |

Inspect readiness, scrape health, pending work, overdue seconds and the worker_error counter before scaling. Keep database connections below the service limit. If Redis loses its queue, restart workers if necessary and leave SQL records intact. Do not reset delivery states by hand. The queue can contain obsolete work after a crash. SQL checks prevent terminal jobs from sending again.

A lost PostgreSQL volume requires a backup and the matching master key. Stop writers, restore the backup into an isolated instance, validate foreign keys and pending counts, then point workers at that instance and an empty dedicated Redis. Reconcile with producer and receiver records before opening ingestion. Restoring a stale backup can repeat side effects or omit recent commits. A pg_dump and pg_restore drill verified both pending obligations and AES-GCM decryption in a separate local database. A full site failover remains untested.
