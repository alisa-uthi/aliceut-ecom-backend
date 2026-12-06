-- Cross-schema references and the transactional guards the ERD marks critical
-- (data-model-erd.md sections 6 and 7). Every module migration left these as plain columns because
-- the table they point at did not exist yet; this migration runs after all of them.
-- References inside one schema, and to catalog.offer, are already inline in their own migrations.

-- Section 6: references to seller.seller_profile.
ALTER TABLE catalog.offer
  ADD CONSTRAINT fk_offer_seller_profile FOREIGN KEY (seller_profile_id) REFERENCES seller.seller_profile (id);
ALTER TABLE catalog.product
  ADD CONSTRAINT fk_product_created_by_seller FOREIGN KEY (created_by_seller_id) REFERENCES seller.seller_profile (id);
ALTER TABLE orders.fulfillment
  ADD CONSTRAINT fk_fulfillment_seller_profile FOREIGN KEY (seller_profile_id) REFERENCES seller.seller_profile (id);
ALTER TABLE notifications.pending_listing_removal_digest
  ADD CONSTRAINT fk_pending_listing_removal_digest_seller FOREIGN KEY (seller_profile_id) REFERENCES seller.seller_profile (id);

-- Section 6: references to pricing.currency.
ALTER TABLE catalog.offer
  ADD CONSTRAINT fk_offer_native_currency FOREIGN KEY (native_currency_code) REFERENCES pricing.currency (code);
ALTER TABLE identity."user"
  ADD CONSTRAINT fk_user_preferred_currency FOREIGN KEY (preferred_currency) REFERENCES pricing.currency (code);
ALTER TABLE orders."order"
  ADD CONSTRAINT fk_order_currency FOREIGN KEY (currency_code) REFERENCES pricing.currency (code);
ALTER TABLE orders.fulfillment
  ADD CONSTRAINT fk_fulfillment_currency FOREIGN KEY (currency_code) REFERENCES pricing.currency (code),
  ADD CONSTRAINT fk_fulfillment_buyer_display_currency FOREIGN KEY (buyer_display_currency) REFERENCES pricing.currency (code);

-- Section 6 and the table sections: references to identity.user.
ALTER TABLE seller.seller_profile
  ADD CONSTRAINT fk_seller_profile_user FOREIGN KEY (user_id) REFERENCES identity."user" (id);
ALTER TABLE seller.kyc_application
  ADD CONSTRAINT fk_kyc_application_reviewer FOREIGN KEY (reviewer_user_id) REFERENCES identity."user" (id);
ALTER TABLE cart.cart
  ADD CONSTRAINT fk_cart_user FOREIGN KEY (user_id) REFERENCES identity."user" (id);
ALTER TABLE orders."order"
  ADD CONSTRAINT fk_order_buyer FOREIGN KEY (buyer_id) REFERENCES identity."user" (id);
ALTER TABLE orders.idempotency_key
  ADD CONSTRAINT fk_idempotency_key_actor FOREIGN KEY (actor_user_id) REFERENCES identity."user" (id);
ALTER TABLE admin.moderation_case
  ADD CONSTRAINT fk_moderation_case_decided_by FOREIGN KEY (decided_by_user_id) REFERENCES identity."user" (id);
ALTER TABLE admin.keyword_blocklist
  ADD CONSTRAINT fk_keyword_blocklist_created_by FOREIGN KEY (created_by) REFERENCES identity."user" (id);
ALTER TABLE notifications.in_app_notification
  ADD CONSTRAINT fk_in_app_notification_recipient FOREIGN KEY (recipient_user_id) REFERENCES identity."user" (id);

-- Section 6: reservations belong to a checkout and, once placed, to one seller's fulfillment.
ALTER TABLE inventory.stock_reservation
  ADD CONSTRAINT fk_stock_reservation_order FOREIGN KEY (order_id) REFERENCES orders."order" (id),
  ADD CONSTRAINT fk_stock_reservation_fulfillment FOREIGN KEY (fulfillment_id) REFERENCES orders.fulfillment (id);

-- Section 7, rule 2 and the order-immutability rule: a snapshot is written once and never re-derived.
-- Order, fulfillment and payment rows are immutable financial records: never deleted, and updated only
-- in the columns that carry state or a replay-guard link (ADR-0024 nulls idempotency_key_id when a key expires).
CREATE FUNCTION orders.reject_row_delete() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION '%.% rows are immutable financial records and are never deleted', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END
$fn$;

-- TG_ARGV lists the columns an UPDATE may change; any other change is refused. TG_ARGV is NULL, not an
-- empty array, when a trigger passes no columns, so it is coalesced: without that, jsonb - NULL is NULL and
-- the comparison is never true, which would leave a fully immutable table unguarded.
CREATE FUNCTION orders.guard_immutable_columns() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF (to_jsonb(NEW) - COALESCE(TG_ARGV, ARRAY[]::text[])) IS DISTINCT FROM (to_jsonb(OLD) - COALESCE(TG_ARGV, ARRAY[]::text[])) THEN
    RAISE EXCEPTION '%.% is a captured snapshot: only (%) may change after insert', TG_TABLE_SCHEMA, TG_TABLE_NAME, array_to_string(TG_ARGV, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER trg_order_no_delete BEFORE DELETE ON orders."order"
  FOR EACH ROW EXECUTE FUNCTION orders.reject_row_delete();
CREATE TRIGGER trg_order_immutable BEFORE UPDATE ON orders."order"
  FOR EACH ROW EXECUTE FUNCTION orders.guard_immutable_columns('idempotency_key_id', 'updated_at');

CREATE TRIGGER trg_fulfillment_no_delete BEFORE DELETE ON orders.fulfillment
  FOR EACH ROW EXECUTE FUNCTION orders.reject_row_delete();
CREATE TRIGGER trg_fulfillment_immutable BEFORE UPDATE ON orders.fulfillment
  FOR EACH ROW EXECUTE FUNCTION orders.guard_immutable_columns(
    'status', 'shipped_at', 'delivered_at', 'refunded_at', 'cancelled_at', 'refund_reason', 'updated_at');

-- A line item is never updated after insert.
CREATE TRIGGER trg_fulfillment_item_no_delete BEFORE DELETE ON orders.fulfillment_item
  FOR EACH ROW EXECUTE FUNCTION orders.reject_row_delete();
CREATE TRIGGER trg_fulfillment_item_immutable BEFORE UPDATE ON orders.fulfillment_item
  FOR EACH ROW EXECUTE FUNCTION orders.guard_immutable_columns();

-- Payment attempts are append-only.
CREATE TRIGGER trg_payment_attempt_no_delete BEFORE DELETE ON orders.payment_attempt
  FOR EACH ROW EXECUTE FUNCTION orders.reject_row_delete();
CREATE TRIGGER trg_payment_attempt_immutable BEFORE UPDATE ON orders.payment_attempt
  FOR EACH ROW EXECUTE FUNCTION orders.guard_immutable_columns('idempotency_key_id');

-- Section 7, rule 6: a checkout in which no seller group succeeded creates no order at all.
-- Checked at commit, so the order and its fulfillments can be inserted in either order inside one transaction.
CREATE FUNCTION orders.require_fulfillment() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM orders.fulfillment WHERE order_id = NEW.id) THEN
    RAISE EXCEPTION 'orders.order % has no fulfillment: a checkout where no group succeeded creates no order', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER trg_order_requires_fulfillment AFTER INSERT ON orders."order"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION orders.require_fulfillment();
