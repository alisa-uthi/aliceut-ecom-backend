-- notifications.email_template, in_app_notification and pending_listing_removal_digest
-- (data-model-erd.md, schema notifications).
-- in_app_notification.recipient_user_id and pending_listing_removal_digest.seller_profile_id are
-- columns only: DB-12 adds the references.

CREATE TABLE IF NOT EXISTS notifications.email_template (
  id           UUID        PRIMARY KEY DEFAULT uuidv7(),
  -- The email template id from user-stories/email-templates.md (ET-01 ... ET-21, ET-13b);
  -- ET-18 has a buyer and a seller variant, picked by payload.portal (ADR-0015).
  template_key TEXT        NOT NULL,
  -- Handlebars subject, HTML body with inline CSS, and plain-text fallback.
  subject      TEXT        NOT NULL,
  body_html    TEXT        NOT NULL,
  body_text    TEXT        NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_email_template_template_key UNIQUE (template_key)
);

CREATE TABLE IF NOT EXISTS notifications.in_app_notification (
  id                UUID        PRIMARY KEY DEFAULT uuidv7(),
  recipient_user_id UUID        NOT NULL,
  type              TEXT        NOT NULL,
  -- Safe display payload only.
  payload           JSONB       NOT NULL,
  -- The event_id of the Kafka event that produced this notification.
  source_event_id   UUID        NOT NULL,
  read_at           TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL,
  -- Composite on purpose: one event fans out to several recipients (every admin gets KYC_SUBMITTED),
  -- so a key on source_event_id alone would let only the first recipient's row in.
  CONSTRAINT ux_in_app_notification_recipient_event UNIQUE (recipient_user_id, source_event_id)
);

-- The unread badge is a COUNT(*) served entirely by this index. It is partial on purpose: it holds only
-- unread rows, so it stays small however much read history accumulates. A plain composite index on the
-- same two columns would index every notification ever created.
CREATE INDEX IF NOT EXISTS ix_in_app_notification_unread
  ON notifications.in_app_notification (recipient_user_id, read_at)
  WHERE read_at IS NULL;

-- Serves the age-based retention delete.
CREATE INDEX IF NOT EXISTS ix_in_app_notification_created_at
  ON notifications.in_app_notification (created_at);

-- Staging for the daily listing-removal digest (ET-09); rows are deleted after the send.
-- BIGSERIAL on purpose: a drained-and-emptied staging table, not a domain aggregate (erd 1).
CREATE TABLE IF NOT EXISTS notifications.pending_listing_removal_digest (
  id                  BIGSERIAL   PRIMARY KEY,
  seller_profile_id   UUID        NOT NULL,
  product_title       TEXT        NOT NULL,
  -- A rendering snapshot of the removal category, taken from the event; notifications keeps its own copy.
  removal_category    TEXT        NOT NULL,
  removal_reason_text TEXT        NOT NULL,
  removed_at          TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_pending_listing_removal_digest_seller_removed
  ON notifications.pending_listing_removal_digest (seller_profile_id, removed_at);

-- Template rows: one per email template in the spec, bodies copied from email-templates.md.
-- The HTML body is the plain-text body in a pre-wrapped block, with HTML-significant characters
-- escaped outside Handlebars expressions. Design polish is a content change, not a schema one.
INSERT INTO notifications.email_template (template_key, subject, body_html, body_text, created_at, updated_at)
SELECT v.template_key, v.subject, v.body_html, v.body_text, now(), now()
FROM (VALUES
  ('ET-18-BUYER', $e0a$Verify your email address — AliceUT$e0a$, $e0b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

Thanks for creating an account. Please verify your email address
to complete registration.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  [VERIFY EMAIL ADDRESS]
  {{verification_link}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

This link expires in {{ttl_hours}} hours and can only be used once.

You can browse the catalog and manage your cart without verifying,
but you cannot place orders until your email is confirmed.

If you didn't create an account, you can ignore this email.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e0b$, $e0c$Hi {{buyer.full_name}},

Thanks for creating an account. Please verify your email address
to complete registration.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  [VERIFY EMAIL ADDRESS]
  {{verification_link}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

This link expires in {{ttl_hours}} hours and can only be used once.

You can browse the catalog and manage your cart without verifying,
but you cannot place orders until your email is confirmed.

If you didn't create an account, you can ignore this email.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e0c$),
  ('ET-18-SELLER', $e1a$Verify your email address — AliceUT$e1a$, $e1b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Thanks for registering as a seller on AliceUT. Please verify your
email address so we can reach you about your application and orders.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  [VERIFY EMAIL ADDRESS]
  {{verification_link}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

This link expires in {{ttl_hours}} hours and can only be used once.

Verifying is not required to submit your KYC application.

If you didn't register, you can ignore this email.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e1b$, $e1c$Hi {{seller.full_name}},

Thanks for registering as a seller on AliceUT. Please verify your
email address so we can reach you about your application and orders.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  [VERIFY EMAIL ADDRESS]
  {{verification_link}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

This link expires in {{ttl_hours}} hours and can only be used once.

Verifying is not required to submit your KYC application.

If you didn't register, you can ignore this email.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e1c$),
  ('ET-19', $e2a$Reset your AliceUT password$e2a$, $e2b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

We received a request to reset the password for your account.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  [RESET PASSWORD]
  {{reset_link}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

This link expires in {{ttl_minutes}} minutes and can only be used once.
After resetting, all other active sessions will be signed out.

If you didn't request this, your account is safe — you can
ignore this email. No changes have been made.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e2b$, $e2c$Hi {{buyer.full_name}},

We received a request to reset the password for your account.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  [RESET PASSWORD]
  {{reset_link}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

This link expires in {{ttl_minutes}} minutes and can only be used once.
After resetting, all other active sessions will be signed out.

If you didn't request this, your account is safe — you can
ignore this email. No changes have been made.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e2c$),
  ('ET-20', $e3a$Your AliceUT password has been changed$e3a$, $e3b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

Your AliceUT password was changed successfully.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CHANGE DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Changed at: {{changed_at}}
  Method:     {{change_method}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

If you made this change, no action is needed. All other active
sessions have been signed out as a security measure.

If you did NOT make this change, your account may be compromised.
Secure your account immediately:
  {{base_url}}/account/security

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e3b$, $e3c$Hi {{buyer.full_name}},

Your AliceUT password was changed successfully.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CHANGE DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Changed at: {{changed_at}}
  Method:     {{change_method}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

If you made this change, no action is needed. All other active
sessions have been signed out as a security measure.

If you did NOT make this change, your account may be compromised.
Secure your account immediately:
  {{base_url}}/account/security

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e3c$),
  ('ET-01', $e4a$Your order {{order_id}} — summary$e4a$, $e4b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},
{{#if buyer.business_logo_url}}&lt;img src="{{buyer.business_logo_url}}" alt="{{buyer.business_name}}" style="max-height:60px;" />{{/if}}
Thank you for your purchase. Here's your order summary.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Placed: {{placed_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

YOUR ITEMS                     (groups repeated per seller)

  Sold by: {{seller_name}}
  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{fulfillment.offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

  Sub-total:          {{fulfillment.subtotal_display}} {{buyer.preferred_currency}}
  Shipping (mock):    {{fulfillment.shipping_display}} {{buyer.preferred_currency}}
  Tax:                {{fulfillment.tax_display}} {{buyer.preferred_currency}}
  Seller total:       {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
  {{#if fx_applied}}  (Converted from {{fulfillment.offer_currency}} using rate captured at checkout){{/if}}
  Tracking number:    {{tracking_number}}
  Estimated delivery: {{eta}}

(repeat seller group)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PURCHASE TOTAL

  {{session.grand_total_display}} {{buyer.preferred_currency}}
  {{#if any_fx_applied}}All amounts converted from seller currencies using rates captured at checkout.{{/if}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[SKIPPED ITEMS]                (section omitted if no skipped items)

The following items were not included because their listing became
unavailable before checkout completed. They remain in your cart.

  • {{item.product_title}} — No longer available
  (repeat per skipped item)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[COULD NOT BE RESERVED]        (section omitted if no failed items)

The following items could not be reserved. They remain in your cart.

  • {{item.product_title}} — {{reason}}
  (repeat per failed item)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT</div>$e4b$, $e4c$Hi {{buyer.full_name}},
{{#if buyer.business_logo_url}}<img src="{{buyer.business_logo_url}}" alt="{{buyer.business_name}}" style="max-height:60px;" />{{/if}}
Thank you for your purchase. Here's your order summary.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Placed: {{placed_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

YOUR ITEMS                     (groups repeated per seller)

  Sold by: {{seller_name}}
  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{fulfillment.offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

  Sub-total:          {{fulfillment.subtotal_display}} {{buyer.preferred_currency}}
  Shipping (mock):    {{fulfillment.shipping_display}} {{buyer.preferred_currency}}
  Tax:                {{fulfillment.tax_display}} {{buyer.preferred_currency}}
  Seller total:       {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
  {{#if fx_applied}}  (Converted from {{fulfillment.offer_currency}} using rate captured at checkout){{/if}}
  Tracking number:    {{tracking_number}}
  Estimated delivery: {{eta}}

(repeat seller group)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PURCHASE TOTAL

  {{session.grand_total_display}} {{buyer.preferred_currency}}
  {{#if any_fx_applied}}All amounts converted from seller currencies using rates captured at checkout.{{/if}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[SKIPPED ITEMS]                (section omitted if no skipped items)

The following items were not included because their listing became
unavailable before checkout completed. They remain in your cart.

  • {{item.product_title}} — No longer available
  (repeat per skipped item)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[COULD NOT BE RESERVED]        (section omitted if no failed items)

The following items could not be reserved. They remain in your cart.

  • {{item.product_title}} — {{reason}}
  (repeat per failed item)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT$e4c$),
  ('ET-02', $e5a$Your order from {{seller_name}} has shipped — Order {{order_id}}$e5a$, $e5b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

Good news — your order from {{seller_name}} is on its way.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Tracking number:    {{tracking_number}}
Estimated delivery: {{eta}}

ITEMS IN THIS SHIPMENT

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Track your order at:
{{base_url}}/orders/{{order_id}}

AliceUT</div>$e5b$, $e5c$Hi {{buyer.full_name}},

Good news — your order from {{seller_name}} is on its way.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Tracking number:    {{tracking_number}}
Estimated delivery: {{eta}}

ITEMS IN THIS SHIPMENT

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Track your order at:
{{base_url}}/orders/{{order_id}}

AliceUT$e5c$),
  ('ET-03', $e6a$Your order from {{seller_name}} has been delivered — Order {{order_id}}$e6a$, $e6b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

Your order from {{seller_name}} has been delivered.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

ITEMS DELIVERED

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT</div>$e6b$, $e6c$Hi {{buyer.full_name}},

Your order from {{seller_name}} has been delivered.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

ITEMS DELIVERED

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT$e6c$),
  ('ET-04', $e7a$Your refund from {{seller_name}} has been processed — Order {{order_id}}$e7a$, $e7b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

A refund for your order from {{seller_name}} has been processed.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
Refunded at: {{refunded_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

{{#if refund_reason}}SELLER'S REASON

  {{refund_reason}}

{{/if}}
REFUNDED ITEMS

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
{{#if fx_applied}}(Converted from {{offer_currency}} using rate captured at checkout){{/if}}

Note: Refunds are processed to your original payment method.
Processing time depends on your payment provider (mock in V1).

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT</div>$e7b$, $e7c$Hi {{buyer.full_name}},

A refund for your order from {{seller_name}} has been processed.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
Refunded at: {{refunded_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

{{#if refund_reason}}SELLER'S REASON

  {{refund_reason}}

{{/if}}
REFUNDED ITEMS

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
{{#if fx_applied}}(Converted from {{offer_currency}} using rate captured at checkout){{/if}}

Note: Refunds are processed to your original payment method.
Processing time depends on your payment provider (mock in V1).

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT$e7c$),
  ('ET-05', $e8a$Everything from order {{order_id}} has been delivered$e8a$, $e8b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

All items from your order have been delivered.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Placed: {{placed_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Your order is now complete.

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT</div>$e8b$, $e8c$Hi {{buyer.full_name}},

All items from your order have been delivered.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Placed: {{placed_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Your order is now complete.

View your order at:
{{base_url}}/orders/{{order_id}}

AliceUT$e8c$),
  ('ET-13', $e9a$Your order from {{seller_name}} could not be fulfilled — refund issued — Order {{order_id}}$e9a$, $e9b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

We were unable to fulfill part of your order because the seller's
account is no longer active. We have issued a full refund for the
affected items.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

REFUNDED ITEMS

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
{{#if fx_applied}}(Converted from {{offer_currency}} using rate captured at checkout){{/if}}

Refunds are processed to your original payment method.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View your orders at:
{{base_url}}/orders/{{order_id}}

We apologise for the inconvenience.

AliceUT</div>$e9b$, $e9c$Hi {{buyer.full_name}},

We were unable to fulfill part of your order because the seller's
account is no longer active. We have issued a full refund for the
affected items.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

REFUNDED ITEMS

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
{{#if fx_applied}}(Converted from {{offer_currency}} using rate captured at checkout){{/if}}

Refunds are processed to your original payment method.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View your orders at:
{{base_url}}/orders/{{order_id}}

We apologise for the inconvenience.

AliceUT$e9c$),
  ('ET-16', $e10a$Your order from {{seller_name}} has been cancelled — refund issued — Order {{order_id}}$e10a$, $e10b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{buyer.full_name}},

Your order from {{seller_name}} has been cancelled and a full refund
has been issued.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
Cancelled at: {{cancelled_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

SELLER'S REASON

  {{cancellation_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REFUNDED ITEMS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
{{#if fx_applied}}(Converted from {{offer_currency}} using rate captured at checkout){{/if}}

Refunds are processed to your original payment method.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View your order at:
{{base_url}}/orders/{{order_id}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e10b$, $e10c$Hi {{buyer.full_name}},

Your order from {{seller_name}} has been cancelled and a full refund
has been issued.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Sold by: {{seller_name}}
Cancelled at: {{cancelled_at}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

SELLER'S REASON

  {{cancellation_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REFUNDED ITEMS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  │ {{item.unit_price_display}} {{buyer.preferred_currency}} each       │
  │ Line total: {{item.line_total_display}} {{buyer.preferred_currency}} │
  │ {{#if fx_applied}}Offer price: {{item.unit_price_offer_display}} {{offer_currency}}{{/if}} │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{buyer.preferred_currency}}
{{#if fx_applied}}(Converted from {{offer_currency}} using rate captured at checkout){{/if}}

Refunds are processed to your original payment method.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View your order at:
{{base_url}}/orders/{{order_id}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e10c$),
  ('ET-06', $e11a$Your seller account is approved — start listing on AliceUT$e11a$, $e11b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Your seller application for {{seller.business_name}} has been reviewed
and approved. Your account is now active.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT'S NEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You can now create product listings and receive orders.

  Create your first listing:
  {{base_url}}/seller/listings/new

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

If you have questions, visit your seller dashboard:
{{base_url}}/seller

AliceUT</div>$e11b$, $e11c$Hi {{seller.full_name}},

Your seller application for {{seller.business_name}} has been reviewed
and approved. Your account is now active.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT'S NEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You can now create product listings and receive orders.

  Create your first listing:
  {{base_url}}/seller/listings/new

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

If you have questions, visit your seller dashboard:
{{base_url}}/seller

AliceUT$e11c$),
  ('ET-07', $e12a$Your seller application was not approved — {{seller.business_name}}$e12a$, $e12b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

We've reviewed your seller application for {{seller.business_name}}
and are unable to approve it at this time.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REASON
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

{{rejection_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT TO DO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You can update your documents and resubmit your application.

  Update and resubmit:
  {{base_url}}/seller/kyc

Please address the reason above before resubmitting.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e12b$, $e12c$Hi {{seller.full_name}},

We've reviewed your seller application for {{seller.business_name}}
and are unable to approve it at this time.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REASON
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

{{rejection_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT TO DO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You can update your documents and resubmit your application.

  Update and resubmit:
  {{base_url}}/seller/kyc

Please address the reason above before resubmitting.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e12c$),
  ('ET-08', $e13a$Your listing is under review — {{product_title}}$e13a$, $e13b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Your listing has been flagged and is temporarily hidden from the
catalog pending admin review.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
LISTING
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Title:       {{product_title}}
  Flagged at:  {{flagged_at}}
  Flag reason: {{flag_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT HAPPENS NEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

An admin will review the listing. If it complies with our policies,
it will be reinstated. If it is removed, you will receive a separate
notification with the reason.

Existing orders for this listing are not affected.

View your listings:
{{base_url}}/seller/listings

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e13b$, $e13c$Hi {{seller.full_name}},

Your listing has been flagged and is temporarily hidden from the
catalog pending admin review.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
LISTING
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Title:       {{product_title}}
  Flagged at:  {{flagged_at}}
  Flag reason: {{flag_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT HAPPENS NEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

An admin will review the listing. If it complies with our policies,
it will be reinstated. If it is removed, you will receive a separate
notification with the reason.

Existing orders for this listing are not affected.

View your listings:
{{base_url}}/seller/listings

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e13c$),
  ('ET-09', $e14a${{listings_count}} listing{{#if listings_count > 1}}s{{/if}} removed from the AliceUT catalog$e14a$, $e14b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

The following listing{{#if listings_count > 1}}s have{{else}} has{{/if}} been removed
from the AliceUT catalog.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REMOVED LISTING{{#if listings_count > 1}}S{{/if}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ┌─────────────────────────────────────────────────┐
  │ {{listing.product_title}}                       │
  │ Removed at: {{listing.removed_at}}              │
  │ Category:   {{listing.removal_category}}        │
  │ Reason:     {{listing.removal_reason}}          │
  └─────────────────────────────────────────────────┘
  (repeat per listing)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PENDING ORDERS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Any orders placed before removal are still active. You are still
responsible for fulfilling them.

  View your orders:
  {{base_url}}/seller/orders

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT TO DO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You may create new, compliant listings. Removed listings
cannot be reactivated.

  Review our policies:
  {{base_url}}/seller/policies

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e14b$, $e14c$Hi {{seller.full_name}},

The following listing{{#if listings_count > 1}}s have{{else}} has{{/if}} been removed
from the AliceUT catalog.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REMOVED LISTING{{#if listings_count > 1}}S{{/if}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  ┌─────────────────────────────────────────────────┐
  │ {{listing.product_title}}                       │
  │ Removed at: {{listing.removed_at}}              │
  │ Category:   {{listing.removal_category}}        │
  │ Reason:     {{listing.removal_reason}}          │
  └─────────────────────────────────────────────────┘
  (repeat per listing)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PENDING ORDERS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Any orders placed before removal are still active. You are still
responsible for fulfilling them.

  View your orders:
  {{base_url}}/seller/orders

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT TO DO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You may create new, compliant listings. Removed listings
cannot be reactivated.

  Review our policies:
  {{base_url}}/seller/policies

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e14c$),
  ('ET-10', $e15a$Your seller account has been suspended$e15a$, $e15b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Your seller account for {{seller.business_name}} has been suspended.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SUSPENSION DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Suspended at: {{suspended_at}}
  Duration:     {{#if is_permanent}}Permanent{{else}}{{duration_label}} (until {{suspended_until}}){{/if}}
  Reason:       {{suspension_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT THIS MEANS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  • Your listings have been removed from the catalog.
  • You cannot access your seller dashboard during this period.
  • Your buyer account is not affected.
  • You are still required to fulfill any pending orders.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PENDING ORDERS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

If you have unfulfilled orders, you must still complete them.
Failure to ship within the order window will result in automatic
refunds to buyers.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e15b$, $e15c$Hi {{seller.full_name}},

Your seller account for {{seller.business_name}} has been suspended.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SUSPENSION DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Suspended at: {{suspended_at}}
  Duration:     {{#if is_permanent}}Permanent{{else}}{{duration_label}} (until {{suspended_until}}){{/if}}
  Reason:       {{suspension_reason}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT THIS MEANS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  • Your listings have been removed from the catalog.
  • You cannot access your seller dashboard during this period.
  • Your buyer account is not affected.
  • You are still required to fulfill any pending orders.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PENDING ORDERS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

If you have unfulfilled orders, you must still complete them.
Failure to ship within the order window will result in automatic
refunds to buyers.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e15c$),
  ('ET-11', $e16a$Your seller account has been reinstated$e16a$, $e16b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Your suspension period has ended and your seller account for
{{seller.business_name}} is now active again.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ACCOUNT STATUS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Reinstated at: {{reinstated_at}}
  Your listings have been restored to the catalog.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Please review our seller policies to avoid future violations:
{{base_url}}/seller/policies

Go to your seller dashboard:
{{base_url}}/seller

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e16b$, $e16c$Hi {{seller.full_name}},

Your suspension period has ended and your seller account for
{{seller.business_name}} is now active again.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ACCOUNT STATUS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Reinstated at: {{reinstated_at}}
  Your listings have been restored to the catalog.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Please review our seller policies to avoid future violations:
{{base_url}}/seller/policies

Go to your seller dashboard:
{{base_url}}/seller

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e16c$),
  ('ET-12', $e17a$Your seller account has been reinstated$e17a$, $e17b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Your seller account for {{seller.business_name}} has been reinstated
by AliceUT following a review.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ACCOUNT STATUS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Reinstated at: {{reinstated_at}}
  {{#if reinstatement_reason}}Reason:        {{reinstatement_reason}}{{else}}Reason:        No reason provided.{{/if}}
  Your listings have been restored to the catalog.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Go to your seller dashboard:
{{base_url}}/seller

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e17b$, $e17c$Hi {{seller.full_name}},

Your seller account for {{seller.business_name}} has been reinstated
by AliceUT following a review.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ACCOUNT STATUS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Reinstated at: {{reinstated_at}}
  {{#if reinstatement_reason}}Reason:        {{reinstatement_reason}}{{else}}Reason:        No reason provided.{{/if}}
  Your listings have been restored to the catalog.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Go to your seller dashboard:
{{base_url}}/seller

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e17c$),
  ('ET-13b', $e18a$Auto-refund issued for order {{order_id}} — account suspended$e18a$, $e18b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

An automatic refund has been issued to the buyer for an order that was
not shipped within the fulfillment window while your account was suspended.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

REFUNDED ITEMS

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{offer_currency}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e18b$, $e18c$Hi {{seller.full_name}},

An automatic refund has been issued to the buyer for an order that was
not shipped within the fulfillment window while your account was suspended.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

REFUNDED ITEMS

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Refund total: {{fulfillment.grand_total_display}} {{offer_currency}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e18c$),
  ('ET-14', $e19a$Your seller application has been received — AliceUT$e19a$, $e19b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

We've received your seller application for {{seller.business_name}}.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
APPLICATION DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Business name: {{seller.business_name}}
  Submitted at:  {{submitted_at}}
  Status:        Under review

  {{#if is_resubmission}}
  ──────────────────────────────
  Resubmission of application {{prior_application_id}}
  Previously rejected: {{prior_rejection_date}}
  {{/if}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT HAPPENS NEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Our team will review your documents. You will receive a separate
email when a decision has been made. Applications are reviewed in
submission order; the review target is 3 business days.

You cannot list products until your application is approved.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e19b$, $e19c$Hi {{seller.full_name}},

We've received your seller application for {{seller.business_name}}.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
APPLICATION DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Business name: {{seller.business_name}}
  Submitted at:  {{submitted_at}}
  Status:        Under review

  {{#if is_resubmission}}
  ──────────────────────────────
  Resubmission of application {{prior_application_id}}
  Previously rejected: {{prior_rejection_date}}
  {{/if}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
WHAT HAPPENS NEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Our team will review your documents. You will receive a separate
email when a decision has been made. Applications are reviewed in
submission order; the review target is 3 business days.

You cannot list products until your application is approved.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e19c$),
  ('ET-15', $e20a$Low stock alert — {{product_title}} · {{sku_label}}$e20a$, $e20b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

Stock for one of your SKUs is running low.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SKU DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Product:   {{product_title}}
  Variant:   {{sku_label}}
  SKU:       {{sku_id}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CURRENT STOCK
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  On hand:   {{on_hand}}
  Reserved:  {{reserved}}
  Available: {{available}}
  Threshold: {{low_stock_threshold}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Update inventory:
{{base_url}}/seller/inventory

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e20b$, $e20c$Hi {{seller.full_name}},

Stock for one of your SKUs is running low.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SKU DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Product:   {{product_title}}
  Variant:   {{sku_label}}
  SKU:       {{sku_id}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CURRENT STOCK
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  On hand:   {{on_hand}}
  Reserved:  {{reserved}}
  Available: {{available}}
  Threshold: {{low_stock_threshold}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Update inventory:
{{base_url}}/seller/inventory

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e20c$),
  ('ET-17', $e21a$New order received — Order {{order_id}}$e21a$, $e21b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">Hi {{seller.full_name}},

You have a new order to fulfill.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Placed:   {{placed_at}}
Ship by:  {{ship_by}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

ITEMS TO SHIP

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Variant: {{item.variant_label}}                 │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Order total: {{fulfillment.grand_total_display}} {{offer_currency}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View shipping address and manage this order:
{{base_url}}/seller/orders/{{order_id}}

AliceUT</div>$e21b$, $e21c$Hi {{seller.full_name}},

You have a new order to fulfill.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ORDER ID: {{order_id}}
Placed:   {{placed_at}}
Ship by:  {{ship_by}}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

ITEMS TO SHIP

  ┌─────────────────────────────────────────────────┐
  │ {{item.product_title}}                          │
  │ Variant: {{item.variant_label}}                 │
  │ Qty: {{item.quantity}}                          │
  └─────────────────────────────────────────────────┘
  (repeat per item)

Order total: {{fulfillment.grand_total_display}} {{offer_currency}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

View shipping address and manage this order:
{{base_url}}/seller/orders/{{order_id}}

AliceUT$e21c$),
  ('ET-21', $e22a$New seller application: {{seller.business_name}}{{#if is_resubmission}} (resubmission){{/if}}$e22a$, $e22b$<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933;white-space:pre-wrap">New seller KYC application received.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
APPLICATION DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Business name: {{seller.business_name}}
  Seller name:   {{seller.full_name}}
  Submitted at:  {{submitted_at}}
  Review by:     {{review_by}}  ⚠ SLA 3 business days
  {{#if is_resubmission}}
  ──────────────────────────────
  Resubmission — prior rejection: {{prior_rejection_date}}
  {{/if}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Review application:
{{base_url}}/admin/kyc/{{application_id}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT</div>$e22b$, $e22c$New seller KYC application received.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
APPLICATION DETAILS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Business name: {{seller.business_name}}
  Seller name:   {{seller.full_name}}
  Submitted at:  {{submitted_at}}
  Review by:     {{review_by}}  ⚠ SLA 3 business days
  {{#if is_resubmission}}
  ──────────────────────────────
  Resubmission — prior rejection: {{prior_rejection_date}}
  {{/if}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Review application:
{{base_url}}/admin/kyc/{{application_id}}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AliceUT$e22c$)
) AS v (template_key, subject, body_html, body_text)
ON CONFLICT (template_key) DO NOTHING;
