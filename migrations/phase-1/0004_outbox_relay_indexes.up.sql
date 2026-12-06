-- Relay, health and retention indexes for platform.outbox_event (cleanup-jobs.md cleanup-outbox-events).
-- The table is empty when this runs on a fresh database, so plain CREATE INDEX inside the migration
-- transaction is correct. An index added LATER to a populated table must be CREATE INDEX CONCURRENTLY
-- in its own untransacted migration (database-migrations.md 5, ADR-0024).

-- FAILED rows: the health count and "oldest failed age", and the 30-day retention delete (updated_at).
CREATE INDEX IF NOT EXISTS ix_outbox_event_failed
  ON platform.outbox_event (updated_at)
  WHERE publication_status = 'FAILED';

-- PUBLISHED rows: the 7-day retention delete (published_at < now() - retention).
CREATE INDEX IF NOT EXISTS ix_outbox_event_published_at
  ON platform.outbox_event (published_at)
  WHERE publication_status = 'PUBLISHED';

-- Per-aggregate ordering: the relay claim asks "is there an earlier FAILED or backing-off row with
-- this key?" for every candidate; this keeps that probe an index lookup over the open rows only.
CREATE INDEX IF NOT EXISTS ix_outbox_event_open_key
  ON platform.outbox_event (key, created_at, id)
  WHERE publication_status <> 'PUBLISHED';

-- A high-churn queue table. A percentage threshold is wrong for it: 2% of a table that holds weeks of
-- PUBLISHED history is hundreds of thousands of dead rows before vacuum runs, while the PENDING rows the
-- relay scans every poll bloat long before that. So vacuum on a fixed count of dead rows (the scale
-- factor is 0, the threshold is the trigger), throttle it lightly so it does not starve the relay
-- (cost delay 2 ms), and keep planner statistics fresh at 2% because the partial indexes depend on them.
ALTER TABLE platform.outbox_event SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 5000,
  autovacuum_vacuum_cost_delay = 2,
  autovacuum_analyze_scale_factor = 0.02
);
