-- Read-only plans against the current dataset. Planner choices depend on statistics.
EXPLAIN (ANALYZE,BUFFERS) SELECT id FROM outbox
WHERE available <= now() AND (expires IS NULL OR expires < now())
ORDER BY available,id LIMIT 50;
EXPLAIN (ANALYZE,BUFFERS) SELECT id FROM events
WHERE tenant=(SELECT tenant FROM events ORDER BY created DESC LIMIT 1)
ORDER BY created DESC LIMIT 50;
EXPLAIN (ANALYZE,BUFFERS) SELECT id FROM deliveries
WHERE finished IS NULL AND tenant=(SELECT tenant FROM deliveries LIMIT 1)
ORDER BY due LIMIT 50;
