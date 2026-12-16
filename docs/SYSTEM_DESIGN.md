# Runtime configuration

| Variable | Default | Effect |
|---|---|---|
| DATABASE_URL, MASTER_KEY | required for service | PostgreSQL DSN and 32-byte key encoded as 64 hex digits |
| REDIS_URL | redis://127.0.0.1:6379 | Dedicated BullMQ and Lua instance |
| HOST, PORT | 127.0.0.1, role default | API 8080 or worker 9091 |
| API_ORIGIN | http://127.0.0.1:8080 | Next server proxy target |
| MODE, MOCK_URL | unset | Only test enables an exact local mock URL |
| LOG | unset | 1 enables Fastify structured logs |
| POOL, CONCURRENCY, ENDPOINT_LIMIT | 12, 8, 4 | Per-process pool, worker slots, distributed per-endpoint slots |
| IDEMPOTENCY_CACHE | unset | 1 enables one-hour Redis hints for duplicate requests. SQL confirms the tenant, key, event ID and fingerprint on every hit |
| QUOTA, CAPACITY | 250, 20000 | CLI provisioning defaults for requests/s and outstanding slots |
| BATCH, MAX_QUEUE | 50, 10000 | Publication batch and soft queue threshold |
| ADMISSION_HIGH | 1000 | Pause at this many waiting Redis jobs or due outbox rows, capped by MAX_QUEUE |
| ADMISSION_MS | 10000 | Maximum wait for admission before 503 |
| ADMISSION_WAITERS | 256 | Maximum requests in the admission gate per API process |
| ADMISSION_POLL_MS | 50 | Resample interval while requests wait |
| POLL_MS, BACKOFF_MS | 150, 2000 | Normal poll and publisher error delay |
| RECHECK_MS, REPAIR_MS | 15000, 30000 | Publication recheck and missing-row scan |
| LEASE_MS, TIMEOUT_MS | 30000, 5000 | Claim and separate DNS / HTTP deadlines. Lease minimum is twice timeout plus 5 seconds |
| BASE_MS, MAX_DELAY_MS, MAX_AGE_MS | 1000, 60000, 86400000 | Full-jitter base, cap including Retry-After and cycle age |
| THRESHOLD, COOLDOWN_MS, PROBE_MS | 5, 30000, 30000 | Transient failures, open interval, half-open ownership interval |
| FLOW_MEMORY, FAIL_EVERY | 768m, disabled | Compose runtime memory limit and mock fault frequency |

Set positive integers for numeric settings. Keep clocks synchronized. Reserve enough PostgreSQL connections for all processes, monitoring and migrations. Use Redis noeviction. Worker count and endpoint limit are independent. A single fixed queue avoids discovery scans and per-tenant worker allocation. Queue depth can overshoot the threshold by concurrent admissions or batches.

Each pending event reserves 32 potential deliveries, equal to the active endpoint cap. Fan-out releases unused slots. A capacity below 32 blocks new events. Bucket and SQL quota checks isolate tenants at admission. The shared FIFO queue cannot guarantee weighted scheduling. Endpoint contention or an open circuit defers work one second without charging an HTTP attempt.

## Admission under load

The API samples the larger of the waiting job count and a bounded count of due SQL tasks. Adding the counts would double-count jobs that still have outbox rows. Requests waiting for space hold no transaction or pool client between checks. A sample releases at most the available slots in local FIFO order. This is a soft threshold. Multiple API instances, new fan-out and publisher batches can overshoot it. SQL tenant capacity checks still run under a row lock. Timeouts and excess waiters return 503 with Retry-After. Configure upstream request timeouts to allow the admission interval plus normal processing time.

Track flow_status labels admission_waiting and admission_due_capped, flow_seconds with kind admission and flow_actions_total for admission_paused, admission_full and admission_timeout. The paused counter records transitions, not requests. Persistent pressure warrants investigating receiver latency, SQL pool saturation and worker capacity.

## Monitoring

Both processes expose /health and /metrics. Keep those paths on an internal network. The API health check tests dependencies. Worker polling health is a separate gauge. The Grafana panels query flow_actions_total, flow_status and flow_seconds. Labels are operation names and outcomes. The end-to-end gauge averages the most recent 1,000 successful initial deliveries. Cycle histograms start at fan-out or replay. The oldest due gauge measures overdue scheduling time. Scrape targets need DNS inside the Compose network. Watch rising pending and overdue work together, failed scrapes, worker errors, DEAD outcomes and repeated probe failures.

The optional cache is off by default. On a hit the API verifies the event, tenant, idempotency key and canonical fingerprint using PostgreSQL before responding, without taking a tenant write lock. Invalid or missing hints use the regular transaction. A verified duplicate can be returned even when new queue admissions are paused. The mandatory Redis token bucket remains separate.
