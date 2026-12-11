-- Serves logout-all, reuse-family revocation and the per-user session count:
--   UPDATE identity.refresh_session SET revoked_at = ... WHERE user_id = $1 AND revoked_at IS NULL
-- ix_refresh_session_user_id covers every row of a user, revoked history included; this partial index holds only the live
-- rows, which stay few per user while revoked rows accumulate until the cleanup job prunes them (ADR-0024).
-- Tables are empty when this runs, so a plain CREATE INDEX is correct (database-migrations.md).
CREATE INDEX IF NOT EXISTS ix_refresh_session_user_active
  ON identity.refresh_session (user_id)
  WHERE revoked_at IS NULL;
