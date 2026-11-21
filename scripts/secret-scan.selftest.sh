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

# tools/test-env.ts is allowlisted by PATTERN, not as a whole file (.gitleaks.toml). Prove both halves
# in a temp tree that mirrors the path: a known fake value is still allowed there, and a different
# secret planted in the same file is detected. The planted value is assembled at runtime.
TREE="$TMP/tree"
mkdir -p "$TREE/tools"
printf "JWT_SECRET: 'test-jwt-secret-test-jwt-secret-0123456789',\n" > "$TREE/tools/test-env.ts"
"$GL" dir --no-banner --config "$CFG" "$TREE" >/dev/null
echo "ok: the known fake test values in tools/test-env.ts are allowed"

printf "aws_access_key_id = '%s%s'\n" 'AKIA' 'QYLPMN5HHHFPZAM4' >> "$TREE/tools/test-env.ts"
if "$GL" dir --no-banner --config "$CFG" "$TREE" >/dev/null 2>&1; then
  echo "FAIL: a different secret planted in tools/test-env.ts was not detected" >&2
  exit 1
fi
echo "ok: a different secret planted in tools/test-env.ts is detected"

# The allowlist is anchored to the exact known literals, so a value that merely LOOKS like one of them
# must still be detected: same prefix, different tail. A prefix wildcard would let it through.
LOOKALIKE="$TMP/lookalike"
mkdir -p "$LOOKALIKE/tools"
printf "JWT_SECRET: '%s%s',\n" 'test-jwt-secret-' 'REALLOOKING123xyz9Q8w7E6r5T4y3U2i1O0pAsDfGhJk' > "$LOOKALIKE/tools/test-env.ts"
if "$GL" dir --no-banner --config "$CFG" "$LOOKALIKE" >/dev/null 2>&1; then
  echo "FAIL: a look-alike of an allowlisted fake value was not detected (the allowlist is too wide)" >&2
  exit 1
fi
echo "ok: a look-alike of an allowlisted value is detected"
