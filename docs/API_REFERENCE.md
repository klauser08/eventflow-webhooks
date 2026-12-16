# HTTP API

All /v1 routes require x-api-key. Use JSON and a 64 KiB maximum request body. POST /v1/events and /v1/replays require an idempotency-key header of 1–128 ASCII letters, digits, underscores, dots or hyphens. Type names follow the same rule. List pages return arrays of up to 50 rows. Supply offset=50 for the second page. Concurrent changes can shift offsets. Endpoint lists contain all active destinations, at most 32.

| Method and path | Contract |
|---|---|
| GET /v1/tenant | Authenticate and return ID, name, quota and capacity |
| PUT /v1/tenant | Rename using a name string of 1–80 characters |
| POST /v1/rotate | Send {} or {"days":30}. The response includes apiKey and expires_at. Rotation immediately revokes the old key |
| GET /v1/audit | Recent tenant administrative actions |
| GET /v1/endpoints | Current subscriptions, latest delivery state and circuit state |
| POST /v1/endpoints | URL, types array and max_attempts integer 1–20. 201 returns id and secret once |
| PUT /v1/endpoints/{id} | Replace types and max_attempts. Register a new endpoint to change URL |
| DELETE /v1/endpoints/{id} | Deactivate. Outstanding work cancels at claim |
| POST /v1/events | Type and object payload. 202 returns id and duplicate |
| GET /v1/events | Recent event summaries |
| GET /v1/events/{id} | Payload, created time and routed time |
| GET /v1/deliveries | Optional event UUID and state filters. state=DEAD lists current failures |
| GET /v1/deliveries/{id} | Status, due time, cycle and paginated attempt history |
| POST /v1/replays | Supply ids array of 1–50 eligible delivery IDs or event UUID. Returns selected ids |
| GET /v1/stats | Counts by state for the current tenant |
| GET /health, /metrics | Dependency readiness and Prometheus exposition on API and worker |
| GET /docs/, /docs/json | Swagger UI and generated OpenAPI on API |

Provision tenants from a trusted terminal using the README commands. There is no global admin HTTP key. A tenant key grants all operations for that tenant. Rotation returns the new key only once. A lost rotation response requires operator recovery.

```sh
base=http://127.0.0.1:8080/v1
curl "$base/endpoints" -H "x-api-key: $KEY" -H 'content-type: application/json' \
 -d '{"url":"http://mock:9000/hook","types":["order.created"],"max_attempts":5}'
curl "$base/deliveries?state=DEAD" -H "x-api-key: $KEY"
curl "$base/replays" -H "x-api-key: $KEY" -H 'idempotency-key: retry-42' \
 -H 'content-type: application/json' -d "{\"ids\":[\"$DELIVERY_ID\"]}"
```

An example first acceptance is `{"id":"7e61738c-3e59-4279-b3dc-f8012a349c12","duplicate":false}`. The equivalent second request returns the same ID and duplicate true. A conflicting body returns 409 with `{"error":"Key conflict"}`. Validation failures use 400, invalid keys 401, missing scoped resources 404, oversized requests 413, quotas 429 and unavailable dependencies or queue overload 503. When capacity stays exhausted, admission returns 503 with Admission deadline exceeded or Admission waiters full. Respect Retry-After and keep the same idempotency key on retry. Replay selects only SUCCEEDED and DEAD records. An empty selection or inaccessible ID yields 409.

## Migrating a client to the v1 API

Replace /events with /v1/events, rename eventType to type, move idempotencyKey into the required header and read id directly from the response. Reconfigure destinations and signing secrets. Custom headers and shared admin-key overrides are intentionally unavailable. Signed bodies include event identity and type. There is no SDK compatibility layer.

## Delivery search

Use `GET /v1/deliveries?q=order&state=SUCCEEDED&offset=0`. Search matches literal substrings of event types, delivery IDs and event IDs without regard to case. Combine it with exact endpoint and event UUIDs using `endpoint` and `event`. Results stay within the authenticated tenant and return up to 50 rows per page. The Deliveries tab applies these filters on Search and resets pagination on Clear.

## Retry policy

Run migrations before starting updated services. Endpoint creation and updates accept `"retry":{"mode":"fixed","base_ms":1500}`. Choose fixed delay or `exponential` for full jitter up to base × 2^(attempt−1). The base is 100–60,000 ms. Retry-After can increase either delay up to the global MAX_DELAY_MS. Attempt and age budgets still apply. Omit retry on update to retain the policy or send null to restore server defaults. Changes apply on the next claim. In Endpoints, open Retry policy to edit it.
