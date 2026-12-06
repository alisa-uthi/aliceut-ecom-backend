-- Indexes the retention sweeps need to run without a table scan (cleanup-jobs.md, ADR-0024).
-- Every cleanup predicate now has an index that matches it. Already in place from earlier migrations:
--   identity.refresh_session      ix_refresh_revoked_at, ix_refresh_lapsed_expires_at, ix_refresh_replaced_by
--   identity.*_token              ix_email_verification_token_expires_at, ix_password_reset_token_expires_at
--   inventory.stock_reservation   ix_stock_reservation_expiry (the abandoned-checkout sweep)
--   orders.idempotency_key        ix_idempotency_key_expires_at
--   orders.order / payment_attempt ix_order_idempotency_key_id, ix_payment_attempt_idempotency_key_id
--   platform.outbox_event         ix_outbox_event_published_at, ix_outbox_event_failed
--   platform.processed_event      ix_processed_event_processed_at
--   seller.seller_profile         ix_seller_profile_suspension_expiry
-- Tables are empty when this runs, so a plain CREATE INDEX is correct (database-migrations.md).

-- cleanup-old-stock-reservations: terminal rows older than the retention window.
-- Partial on the three terminal statuses, so the live ACTIVE rows the application reads never enter it.
CREATE INDEX IF NOT EXISTS ix_stock_reservation_terminal_updated_at
  ON inventory.stock_reservation (updated_at)
  WHERE status IN ('EXPIRED', 'CONSUMED', 'RELEASED');

-- cleanup of read in-app notifications: read_at IS NOT NULL AND read_at < now() - retention.
-- Partial on read rows, the mirror of ix_in_app_notification_unread, so unread rows stay out of it.
CREATE INDEX IF NOT EXISTS ix_in_app_notification_read_at
  ON notifications.in_app_notification (read_at)
  WHERE read_at IS NOT NULL;

-- Replaced: (created_at) matched no documented predicate, since retention is keyed on read_at.
DROP INDEX IF EXISTS notifications.ix_in_app_notification_created_at;
