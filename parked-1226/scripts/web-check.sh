#!/bin/bash
# Step D check: lockfile, install, tsc, node tests, next build. Deletes node_modules and .next after.
set -u
cd "$HOME/yaver-cleanup-1226/web" || exit 1
export npm_config_cache=${SCRATCH:?set SCRATCH to a big scratch disk}/npm-cache
export NEXT_TELEMETRY_DISABLED=1
rc=0
echo "== lockfile"; npm install --package-lock-only --ignore-scripts --no-audit --no-fund 2>&1 | tail -3 || rc=1
echo "== npm ci"; npm ci --no-audit --no-fund 2>&1 | tail -3 || rc=1
echo "== tsc"; npx tsc --noEmit 2>&1 | tail -40; [ ${PIPESTATUS[0]} -eq 0 ] || rc=1
echo "== node tests"
for t in $(git ls-files | grep -E '\.test\.(ts|mts|mjs)$'); do
  if out=$(node --experimental-strip-types --no-warnings --test "$t" 2>&1); then echo "PASS $t"; else echo "FAIL $t"; echo "$out" | grep -E "not ok|Error|expected|actual" | head -8; rc=1; fi
done
echo "== discovery + totp"; npm run -s test:discovery 2>&1 | tail -2 || rc=1
echo "== next build"; if [ "${SKIP_BUILD:-0}" != 1 ]; then NODE_OPTIONS=--max-old-space-size=2048 npx next build 2>&1 | tail -45; [ ${PIPESTATUS[0]} -eq 0 ] || rc=1; fi
rm -rf .next node_modules tsconfig.tsbuildinfo
echo "== rc=$rc"
