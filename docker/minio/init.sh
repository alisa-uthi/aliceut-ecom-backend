#!/bin/sh
# One-shot: three buckets + the application service account (docker-compose-topology 6, ADR-0023).
# Idempotent. The app authenticates with MINIO_ACCESS_KEY, never the root credentials.
set -eu

until mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"; do
  echo 'Waiting for MinIO...'; sleep 2
done

mc mb --ignore-existing local/product-images
mc mb --ignore-existing local/kyc-documents
mc mb --ignore-existing local/user-assets
mc anonymous set download local/product-images
# A volume initialised under the superseded public design is made private again.
mc anonymous set none local/user-assets/logos > /dev/null 2>&1 || true

if ! mc admin user info local "$MINIO_ACCESS_KEY" > /dev/null 2>&1; then
  mc admin user add local "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
fi
mc admin policy attach local readwrite --user "$MINIO_ACCESS_KEY" > /dev/null 2>&1 || true
echo 'Buckets and application service account ready.'
