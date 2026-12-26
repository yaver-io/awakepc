#!/bin/bash
# Step F check. Deletes node_modules after.
set -u
cd "$HOME/yaver-cleanup-1226/backend" || exit 1
export npm_config_cache=${SCRATCH:?set SCRATCH to a big scratch disk}/npm-cache
rc=0
echo "== npm ci"; npm ci --no-audit --no-fund 2>&1 | tail -2 || rc=1
echo "== tsc"; npx tsc --noEmit -p convex 2>&1 | head -80; [ ${PIPESTATUS[0]} -eq 0 ] || rc=1
echo "== named tests"
node --experimental-strip-types --no-warnings --test convex/ownership.test.ts convex/ownershipWiring.test.ts convex/boxPolicy.test.ts 2>&1 | grep -E "^# (tests|pass|fail)|^not ok" ; [ ${PIPESTATUS[0]} -eq 0 ] || rc=1
echo "== all backend tests"
for t in $(git ls-files convex | grep -E '\.test\.(ts|mts|mjs)$'); do
  if out=$(node --experimental-strip-types --no-warnings --test "$t" 2>&1); then echo "PASS $t"; else echo "FAIL $t"; echo "$out" | grep -E "not ok|Error|expected|actual|is gone" | head -6; rc=1; fi
done
echo "== public auth check"; node scripts/check-convex-public-auth.mjs 2>&1 | tail -5; [ ${PIPESTATUS[0]} -eq 0 ] || rc=1
rm -rf node_modules
echo "== rc=$rc"
