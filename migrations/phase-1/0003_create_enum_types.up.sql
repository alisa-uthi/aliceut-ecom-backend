-- Every application enum, before any table that uses one (data-model-erd.md 4).
-- CREATE TYPE has no IF NOT EXISTS, and none is faked here on purpose: an enum that already exists
-- (possibly with different labels) must fail this migration loudly, not be silently accepted. The
-- down script is the idempotent half (DROP TYPE IF EXISTS), so up -> down -> up always works.
-- promotion_*, discount_type and stacking_policy are FUTURE and deliberately absent (erd 4, 8).
CREATE TYPE identity.account_type AS ENUM ('B2C', 'B2B');
CREATE TYPE identity.user_status AS ENUM ('ACTIVE', 'SUSPENDED', 'BANNED');
CREATE TYPE identity.oauth_provider AS ENUM ('GOOGLE', 'FACEBOOK');
CREATE TYPE identity.portal_type AS ENUM ('BUYER', 'SELLER', 'ADMIN');
CREATE TYPE catalog.product_status AS ENUM ('ACTIVE', 'REMOVED');
CREATE TYPE catalog.offer_status AS ENUM ('ACTIVE', 'INACTIVE', 'REMOVED', 'FLAGGED');
CREATE TYPE pricing.price_type AS ENUM ('LIST', 'SALE');
CREATE TYPE inventory.reservation_status AS ENUM ('ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED');
CREATE TYPE orders.placement_outcome AS ENUM ('FULLY_PLACED', 'PARTIALLY_PLACED');
CREATE TYPE orders.fulfillment_status AS ENUM ('PENDING', 'SHIPPED', 'DELIVERED', 'REFUNDED', 'CANCELLED');
CREATE TYPE orders.payment_status AS ENUM ('SIMULATED_SUCCESS', 'SIMULATED_FAILURE');
CREATE TYPE seller.seller_kyc_status AS ENUM ('PENDING_KYC', 'APPROVED', 'REJECTED');
CREATE TYPE seller.seller_suspension_status AS ENUM ('ACTIVE', 'SUSPENDED');
CREATE TYPE seller.kyc_status AS ENUM ('PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED');
CREATE TYPE admin.moderation_status AS ENUM ('OPEN', 'RESOLVED', 'DISMISSED');
CREATE TYPE admin.moderation_decision AS ENUM ('REMOVE', 'DISMISS');
CREATE TYPE admin.moderation_source AS ENUM ('KEYWORD_MATCH', 'PROHIBITED_CATEGORY', 'ADMIN_MANUAL');
CREATE TYPE admin.removal_category AS ENUM ('PROHIBITED_CATEGORY', 'IP_VIOLATION', 'MISLEADING', 'OTHER');
CREATE TYPE admin.blocklist_enforcement AS ENUM ('BLOCK', 'FLAG');
CREATE TYPE platform.outbox_publication_status AS ENUM ('PENDING', 'PUBLISHED', 'FAILED');
