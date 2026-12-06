ALTER TABLE IF EXISTS platform.outbox_event RESET (
  autovacuum_vacuum_scale_factor,
  autovacuum_vacuum_threshold,
  autovacuum_vacuum_cost_delay,
  autovacuum_analyze_scale_factor
);
DROP INDEX IF EXISTS platform.ix_outbox_event_open_key;
DROP INDEX IF EXISTS platform.ix_outbox_event_published_at;
DROP INDEX IF EXISTS platform.ix_outbox_event_failed;
