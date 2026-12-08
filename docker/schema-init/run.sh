#!/bin/sh
# Wrapper around the backend's own registration script (ADR-0012): CI and compose run the same
# logic. Once tools/avro/register-schemas.js and libs/contracts/avro/*.avsc exist this is a
# straight `exec node`, and an incompatible schema fails the container (and so every consumer).
# Until they exist (Sprint 0: no events contract yet) it says so and exits 0, instead of
# failing and blocking the consumers on a script nobody has written.
set -eu

SCRIPT=/backend/tools/avro/register-schemas.js
export AVRO_SCHEMA_DIR=/backend/libs/contracts/avro

if [ ! -f "$SCRIPT" ]; then
  echo "schema-init: $SCRIPT not present yet - nothing to register (skipping)."
  exit 0
fi
if ! ls "$AVRO_SCHEMA_DIR"/*.avsc > /dev/null 2>&1; then
  echo "schema-init: no .avsc files under libs/contracts/avro yet - nothing to register (skipping)."
  exit 0
fi
exec node "$SCRIPT"
