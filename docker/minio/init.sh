#!/bin/sh
# One-shot: three buckets + the least-privilege application account (docker-compose-topology 6, ADR-0023).
# Idempotent. The app authenticates with MINIO_ACCESS_KEY, never the root credentials.
set -eu

# Credentials via env (MC_HOST_<alias>), not on the command line.
export MC_HOST_local="http://${MINIO_ROOT_USER}:${MINIO_ROOT_PASSWORD}@minio:9000"
until mc ls local > /dev/null 2>&1; do
  echo 'Waiting for MinIO...'; sleep 2
done

mc mb --ignore-existing local/product-images
mc mb --ignore-existing local/kyc-documents
mc mb --ignore-existing local/user-assets

# product-images: anonymous s3:GetObject only (no anonymous ListBucket).
mc anonymous set-json /product-images-anon.json local/product-images
# Everything else is private by default, and asserted: a failure here must stop the stack.
for bucket in kyc-documents user-assets; do
  mc anonymous set none "local/$bucket"
  state=$(mc anonymous get "local/$bucket")
  case "$state" in
    *private*) ;;
    *) echo "ERROR: local/$bucket is not private: $state" >&2; exit 1 ;;
  esac
done
# A volume initialised under the superseded public-logos design may carry a prefix rule.
mc anonymous set none local/user-assets/logos

# Application account: always (re)set so a rotated MINIO_SECRET_KEY applies, then least privilege only.
mc admin user add local "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
mc admin policy create local aliceut-app /app-policy.json
mc admin policy attach local aliceut-app --user "$MINIO_ACCESS_KEY" > /dev/null 2>&1 || true
# Volumes created earlier attached the broad built-in policy; remove it.
mc admin policy detach local readwrite --user "$MINIO_ACCESS_KEY" > /dev/null 2>&1 || true
echo 'Buckets and application service account ready.'
