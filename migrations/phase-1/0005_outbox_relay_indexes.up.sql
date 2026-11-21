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

-- A high-churn queue table: vacuum after 2% dead rows instead of the 20% default.
ALTER TABLE platform.outbox_event SET (autovacuum_vacuum_scale_factor = 0.02);
