# EventFlow benchmark results

## Public runs

The [strict run on c6c37f6](https://github.com/klauser08/eventflow-webhooks/actions/runs/49838828806) accepted 100,000 single submissions at 214.89 events per second and drained in 468.57 seconds. The mock received 100,000 requests with 100,000 distinct delivery IDs. Both tenants reconciled with zero outstanding work. The [previous public run](https://github.com/klauser08/eventflow-webhooks/actions/runs/49834950594) also reconciled every event.

The harness uses 20 clients, two in-process workers and a local mock. Compare reliability counts before comparing timings across hosted machines. See [release assets](https://github.com/klauser08/eventflow-webhooks/releases) for measurements tied to tagged builds.

## Historical results before publication

The remaining measurements predate publication. Historical JSON omits private commit and run IDs. The original baseline predates the admission fix.

### Release check with the PostgreSQL disconnect guard

The strict rerun sent 100,000 requests once each. All received HTTP 202. The benchmark matched the acknowledged ID set to the committed, routed events and the successful delivery ID set to the mock receiver's observations. The receiver counted 100,000 requests with 100,000 distinct IDs. No outbox work remained.

| Tenant | Acknowledged | Committed events | Successful deliveries | p95 acknowledgement | p95 completion |
|---|---:|---:|---:|---:|---:|
| Heavy | 90,000 | 90,000 | 90,000 | 159.75 ms | 6.53 s |
| Light | 10,000 | 10,000 | 10,000 | 138.91 ms | 6.48 s |

The runner accepted 190.57 events per second over 524.74 seconds and finished draining at 527.69 seconds. Sampled queue depth peaked at 1,035. PostgreSQL fsync, synchronous_commit and full_page_writes were on. The [raw result](../bench/results/actions-release.json) records the runner, inputs and counts. This trial used a local mock and did not inject a disconnect. The integration suite tests disconnect recovery separately.

The workflow now writes the result directly to a file so a failing Node process fails the step even if it produced a report. It also rejects an empty file. The summary step runs even on failure.

### 100,000 requests on GitHub Actions

The strict run returned 100,000 HTTP 202 responses from 100,000 single submissions. PostgreSQL held 100,000 distinct events and 100,000 successful deliveries. The mock counted exactly 100,000 requests and 100,000 distinct delivery IDs. Every stored event ID matched an acknowledged ID, every delivery ID matched a receiver observation and the outbox drained to zero.

| Metric | Before | After |
|---|---:|---:|
| HTTP 503, Queue saturated | 10,568 | 0 |
| Accepted and delivered | 89,432 | 100,000 |
| Accepted per second | 177.12 | 200.48 |
| Highest sampled queue depth | 10,082 | 1,035 |
| Time to submit, seconds | 504.93 | 498.81 |
| Total through drain, seconds | 550.25 | 501.86 |
| Heavy tenant p95 HTTP, ms | 153.42 | 147.09 |
| Light tenant p95 HTTP, ms | 83.61 | 129.43 |
| Heavy tenant p95 completion, seconds | 83.29 | 5.90 |
| Light tenant p95 completion, seconds | 83.28 | 5.87 |

The trade-off was visible in the smaller tenant's HTTP p95, which rose by about 46 ms. The new gate spent 1,963 intervals entering a paused state. It waited before accepting work, without retrying HTTP requests. The two runs used different GitHub-hosted two-core machines. The baseline ran on AMD EPYC and the follow-up on Intel Xeon. Treat timing differences as observations from one trial per build. [Baseline JSON](../bench/results/actions-before.json) and [fixed JSON](../bench/results/actions-after.json) include machine details, counts and latency distributions.

#### Failure mechanism

The earlier Windows trial recorded 4,305 responses with status 503 and no response bodies. Its exact breakdown cannot be reconstructed. The instrumented Actions baseline reproduced the failure mechanism. All 10,568 rejections carried the API's Queue saturated reason. The previous API rejected each new submission immediately when Redis showed at least 10,000 waiting jobs. Rejections occurred before the database transaction. A single event can require both routing and delivery jobs. Publication previously submitted whole batches even with only a few free slots.

The fix keeps MAX_QUEUE at 10,000. Each API instance coalesces concurrent pressure checks, measures both Redis depth and ready PostgreSQL work and waits in arrival order at an earlier threshold. Publishers clip batches to remaining space and complete publication by matching task ID and claim token. Sustained overload can still return a bounded 503 with Retry-After. [Configuration](SYSTEM_DESIGN.md) describes the limits.

#### Reproduce the comparison

Use the **100k delivery benchmark** workflow on a clean runner with the default strict setting. From a trusted checkout with GitHub CLI access run `gh workflow run benchmark.yml --ref main -f observe=false`. The workflow writes JSON to the Actions summary and log. The historical baseline used observe=true to allow rejections while still requiring every acceptance to reconcile. Its successful job status alone does not mean every request was accepted.

Both runs used PostgreSQL 17.12 and Redis 7.4.12, Node 24.22.3, 20 clients, two in-process workers, 90/10 tenant traffic, one subscriber per event, a 256-character field, endpoint concurrency 16, a 20-minute drain deadline and the same per-tenant capacity. The benchmark checks fsync, synchronous_commit and full_page_writes before sending. All three were on in both runs. Strict mode fails on a rejected request, an unmatched ID, an unfinished event, a failed delivery, pending outbox work or unexpected receiver count. Use an isolated database and Redis because the final outbox check is global.

### Historical Windows results

The 100,000-request run returned 95,695 acknowledgements and 4,305 HTTP 503 responses. PostgreSQL contained 95,695 distinct events, 95,695 logical deliveries and 95,695 successes for those tenants at drain. The receiver counted 95,695 requests. No count discrepancy was observed among accepted events. This is one run and cannot establish a general zero-loss guarantee. The queue peaked at a sampled 10,058 jobs and p95 completion time exceeded 65 seconds. The earlier harness grouped 503s by status, so it cannot prove the reason for every rejection.

### EventFlow trials

Two worker instances in one Node process, 20 concurrent HTTP clients and two tenants at 90/10 traffic. One endpoint per tenant and a 256-character ASCII field unless noted. The local receiver returns 204. Endpoint limit 4 is the default. Times include the local network stack. Terminal latency uses committed event row time to delivery completion. Acknowledgement percentiles cover accepted HTTP responses.

| Run | Endpoint limit | Accepted/s | Total drain s | Heavy / light p95 ack ms | Heavy / light p95 terminal ms | Successful deliveries |
|---|---:|---:|---:|---:|---:|---:|
| trial1 | 4 | 213.8 | 8.17 | 147 / 100 | 4374 / 2223 | 1000 |
| trial2 | 4 | 225.9 | 7.47 | 116 / 77 | 4139 / 2003 | 1000 |
| trial3 | 4 | 200.3 | 8.25 | 129 / 87 | 4332 / 2546 | 1000 |
| limit16-1 | 16 | 244.3 | 5.39 | 112 / 79 | 1827 / 1811 | 1000 |
| limit16-2 | 16 | 237.2 | 5.49 | 114 / 77 | 1547 / 1552 | 1000 |
| limit16-3 | 16 | 260.1 | 5.21 | 96 / 66 | 1673 / 1649 | 1000 |
| large, 10k | 4 | 252.8 | 56.68 | 113 / 73 | 30808 / 18836 | 10000 |
| sustained, 100k | 16 | 215.6 | 476.72 | 130 / 70 | 65542 / 65533 | 95695 |
| failures, 1k | 16 | 231.0 | 11.53 | 142 / 87 | 4415 / 4520 | 2000 |

Increasing endpoint concurrency from 4 to 16 reduced median total time from 8.17 s to 5.39 s in the three small trials per setting. These were sequential, unrandomized runs. Cache state and background work may affect the difference. The default remains 4 to limit receiver pressure. The failure workload used two subscribers per event, 2,048 ASCII characters and a 503 on every tenth request. It recorded 2,222 requests for 2,000 successful logical deliveries.

In the sustained trial p50/p95/p99 acknowledgement latency was 92.94/129.76/154.27 ms for heavy traffic and 50.68/70.42/88.18 ms for light traffic. Both tenants waited in the shared backlog. The observed light-tenant acknowledgement advantage did not protect terminal latency. The Node process reported 275.84 user CPU seconds, 134.22 system CPU seconds and approximately 377 MiB RSS at the end. This excludes the database and Redis and is not peak system memory.

### Reproduction

[Raw JSON](../bench/results) include additional percentiles, durations, sample queue depth, CPU, RSS and host metadata. Percentile arrays are p50, p95 and p99 in milliseconds. Acknowledgement arrays list heavy then light. Windows 10.0.26300, Intel Core Ultra 5 225H, 14 logical CPUs reported, 16.64 GB RAM, Node 24.22.3, PostgreSQL reporting 19.0, Redis 5.0.14.1. PostgreSQL used ordinary commit settings. These are local development figures. Builds and other tasks overlapped portions of the larger runs.

Follow [testing setup](TESTING.md). Stop other workers and the mock. Use the default timeout. Run `node --env-file=.env.test tests/bench.ts` for each trial. The process provisions new tenants. Set these environment values per run.

| Workload | Overrides |
|---|---|
| Small | Defaults, repeat three times |
| Higher limit | ENDPOINT_LIMIT=16, repeat three times |
| Large | N=10000 DRAIN_MS=300000 |
| Sustained | N=100000 ENDPOINT_LIMIT=16 DRAIN_MS=1200000 |
| Failures | TARGETS=2 BYTES=2048 ENDPOINT_LIMIT=16 FAIL_EVERY=10 |

The drain deadline starts with ingestion. Compare accepted counts with event, delivery and terminal totals before interpreting results. The optional k6 driver accepts URL, KEY, RUN, CLIENTS, N and BYTES. Set a unique RUN for each trial. Set DUPLICATE=1 to reuse a key. The follow-up validation installed k6 2.4.0. See the additional measurements below.

### k6 release measurements

A separate native run used k6 2.4.0, Node 24, PostgreSQL 17.12 and Redis 5.0.14.1 with the optional idempotency hint enabled. The first two checks used a 5,000 requests/s tenant with no subscribers to isolate ingestion. The final check used a new tenant, two separate worker processes on the same host, one subscribed mock endpoint and a 256-character payload field. The benchmark uses HTTP 202 as its acceptance check. Database queries after drain supplied the event and delivery counts.

| Input | HTTP 202 | HTTP p95 | Durable result |
|---|---:|---:|---|
| [1,000 unique keys, 20 virtual users](../bench/results/k6.txt) | 1,000 | 45.77 ms | 1,000 routed events |
| [100 submissions, 100 virtual users, one key](../bench/results/k6-duplicate.txt) | 100 | 69.85 ms | 1 routed event |
| [120 seconds at 30 requests/s](../bench/results/k6-steady.txt) | 3,601 | 7.03 ms | 3,601 events, deliveries and successes |

The sustained run was rate controlled. Its request count includes the scheduler boundary. HTTP latency excludes asynchronous delivery time. The 120-second test is a short stability check. It does not establish capacity or long-term availability.

Export URL as the API origin without /v1 and KEY as the disposable tenant key. Use a unique RUN per invocation. For the third run register an endpoint subscribed to bench, launch two workers sharing the database, Redis and encryption key, and assign different health ports. Example commands for a POSIX shell follow.

```sh
RUN=unique-01 k6 run bench/load.js
RUN=duplicate-01 N=100 CLIENTS=100 DUPLICATE=1 k6 run bench/load.js
RUN=steady-01 DURATION=120s RATE=30 k6 run bench/load.js
```
