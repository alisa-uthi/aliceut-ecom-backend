#!/usr/bin/env bash
# Proves the secret scan works: a fake secret in a temp dir must be detected (exit 1),
# and the same dir without it must pass (exit 0). The fake secret is assembled at runtime
# so no secret-shaped literal is ever committed.
# Usage: GITLEAKS=/path/to/gitleaks scripts/secret-scan.selftest.sh   (defaults to `gitleaks` on PATH)
set -euo pipefail
GL="${GITLEAKS:-gitleaks}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "NODE_ENV=test" > "$TMP/clean.env"
"$GL" dir --no-banner "$TMP" >/dev/null
echo "ok: clean directory passes"

# AWS access key id shape, built from parts.
printf 'aws_access_key_id = %s%s\n' 'AKIA' 'QYLPMN5HHHFPZAM4' > "$TMP/leak.txt"
if "$GL" dir --no-banner "$TMP" >/dev/null 2>&1; then
  echo "FAIL: fake secret was not detected" >&2
  exit 1
fi
echo "ok: fake secret is detected"

# There is no gitleaks config and no allowlist, so no path is exempt. Prove it: a secret planted in a file at
# tools/test-env.ts is detected. The planted value is assembled at runtime.
TREE="$TMP/tree"
mkdir -p "$TREE/tools"
printf "NODE_ENV: 'test',
" > "$TREE/tools/test-env.ts"
"$GL" dir --no-banner "$TREE" >/dev/null
printf "aws_access_key_id = '%s%s'
" 'AKIA' 'QYLPMN5HHHFPZAM4' >> "$TREE/tools/test-env.ts"
if "$GL" dir --no-banner "$TREE" >/dev/null 2>&1; then
  echo "FAIL: a secret planted in tools/test-env.ts was not detected" >&2
  exit 1
fi
echo "ok: a secret planted in tools/test-env.ts is detected"

# The real test env values must pass on their own, with no exemption.
REPO="$(cd "$(dirname "$0")/.." && pwd)"
"$GL" dir --no-banner "$REPO/tools/test-env.ts" >/dev/null
echo "ok: the checked-in tools/test-env.ts passes with no allowlist"
