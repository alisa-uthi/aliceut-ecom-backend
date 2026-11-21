DROP INDEX IF EXISTS platform.ix_processed_event_processed_at;
DROP TABLE IF EXISTS platform.processed_event;
DROP INDEX IF EXISTS platform.ix_outbox_event_pending;
DROP TABLE IF EXISTS platform.outbox_event;
