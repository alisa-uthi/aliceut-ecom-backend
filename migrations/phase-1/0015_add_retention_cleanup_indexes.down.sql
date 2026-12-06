DROP INDEX IF EXISTS inventory.ix_stock_reservation_terminal_updated_at;
DROP INDEX IF EXISTS notifications.ix_in_app_notification_read_at;
-- Restore the index 0015 replaced. Guarded on the table, so this script is a no-op when run again
-- after every migration has been reverted (the idempotent-down check does exactly that).
DO $do$
BEGIN
  IF to_regclass('notifications.in_app_notification') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS ix_in_app_notification_created_at
      ON notifications.in_app_notification (created_at);
  END IF;
END
$do$;
