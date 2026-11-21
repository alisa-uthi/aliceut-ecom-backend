#!/bin/sh
# One-shot topic provisioning (docker-compose-topology 6/9; kafka-events.md 1, 3, 4).
# Every event topic, one DLQ per consumer group, and email.outbound.dlq. Idempotent
# (--if-not-exists). Broker auto-creation is OFF, so this script is the only thing that
# creates a topic with the right retention. Keep the lists in step with kafka-events.md.
set -eu

K=/opt/kafka/bin/kafka-topics.sh
B="${KAFKA_BOOTSTRAP:-kafka:9092}"
STD_MS="${KAFKA_TOPIC_RETENTION_MS:-604800000}"
AUTH_MS="${KAFKA_AUTH_TOPIC_RETENTION_MS:-86400000}"

create() {
  "$K" --bootstrap-server "$B" --create --if-not-exists --topic "$1" \
    --partitions 1 --replication-factor 1 --config "retention.ms=$2"
}

STANDARD='seller.kyc.submitted seller.kyc.decided seller.suspended
  seller.suspension_expired seller.reinstated seller.profile_changed
  seller.suspension_amended
  fulfillment.placed fulfillment.shipped fulfillment.delivered
  fulfillment.refunded fulfillment.cancelled fulfillment.refund_suspended_seller
  order.finalized order.completed product.changed offer.changed
  listing.soft_deleted inventory.changed inventory.low_stock
  inventory.reservation_expired fx_rate.updated listing.flagged
  moderation.listing.removed pii.accessed keyword_blocklist.changed'

# Raw single-use credential tokens in the payload: 24 h retention.
AUTH='auth.email_verification_requested auth.password_reset_requested
  auth.password_changed'

DLQ='notification.kyc-submitted notification.kyc-decided
  notification.seller-suspended notification.seller-reinstated
  notification.suspension-expired notification.fulfillment-placed
  notification.fulfillment-seller-alert notification.fulfillment-shipped
  notification.fulfillment-delivered notification.fulfillment-refunded
  notification.fulfillment-cancelled notification.refund-suspended-seller-buyer
  notification.refund-suspended-seller-seller notification.order-summary
  notification.order-completed notification.low-stock
  notification.listing-flagged notification.listing-removed
  search.product-changed search.offer-changed
  search.inventory-changed search.reservation-expired search.seller-suspended
  search.seller-reinstated search.suspension-expired search.listing-flagged
  search.listing-removed search.listing-soft-deleted
  search.seller-profile-changed search.fx-rate-updated
  inventory.fulfillment-placed inventory.fulfillment-shipped
  inventory.fulfillment-cancelled inventory.fulfillment-refunded
  orders.delivery-tracker platform.audit'

# DLQs fed only by 24 h auth.* topics: a dead-lettered message parks the live token.
AUTH_DLQ='notification.email-verification notification.password-reset
  notification.password-changed'

for t in $STANDARD; do create "$t" "$STD_MS"; done
for t in $AUTH; do create "$t" "$AUTH_MS"; done
for g in $DLQ; do create "$g.dlq" "$STD_MS"; done
for g in $AUTH_DLQ; do create "$g.dlq" "$AUTH_MS"; done
create email.outbound.dlq "$STD_MS"
echo 'Topics ready: event topics, one dead-letter topic per consumer group, email.outbound.dlq.'
