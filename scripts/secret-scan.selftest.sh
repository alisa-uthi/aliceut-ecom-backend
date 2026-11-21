#!/usr/bin/env bash
# Proves the secret scan works: a fake secret in a temp dir must be detected (exit 1),
# and the same dir without it must pass (exit 0). The fake secret is assembled at runtime
# so no secret-shaped literal is ever committed.
# Usage: GITLEAKS=/path/to/gitleaks scripts/secret-scan.selftest.sh   (defaults to `gitleaks` on PATH)
set -euo pipefail
GL="${GITLEAKS:-gitleaks}"
CFG="$(cd "$(dirname "$0")/.." && pwd)/.gitleaks.toml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "NODE_ENV=test" > "$TMP/clean.env"
"$GL" dir --no-banner --config "$CFG" "$TMP" >/dev/null
echo "ok: clean directory passes"

# AWS access key id shape, built from parts.
printf 'aws_access_key_id = %s%s\n' 'AKIA' 'QYLPMN5HHHFPZAM4' > "$TMP/leak.txt"
if "$GL" dir --no-banner --config "$CFG" "$TMP" >/dev/null 2>&1; then
  echo "FAIL: fake secret was not detected" >&2
  exit 1
fi
echo "ok: fake secret is detected"
