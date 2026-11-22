-- Baseline. btree_gist is needed by pricing.offer_price EXCLUDE USING gist (offer_id WITH =, ...):
-- core PostgreSQL ships no GiST operator class for uuid. It is a bundled, trusted contrib module in
-- postgres:18-alpine, so it needs no superuser and no custom image (database-migrations.md 2).
CREATE EXTENSION IF NOT EXISTS btree_gist;
