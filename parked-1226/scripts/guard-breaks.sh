#!/bin/bash
# Break each guard once in a throwaway checkout of origin/main, run the box tests, expect FAIL, restore.
set -u
export GOCACHE=${SCRATCH:?set SCRATCH to a big scratch disk}/gocache GOTMPDIR=${SCRATCH:?set SCRATCH to a big scratch disk}/gotmp GOGC=50 GOFLAGS=-p=2
mkdir -p "$GOTMPDIR"
WT=${SCRATCH:?set SCRATCH to a big scratch disk}/guardbreak-wt
cd "$HOME/Workspace/yaver.io" || exit 1
git worktree remove --force "$WT" 2>/dev/null
git fetch -q origin
git worktree add -q --detach --no-checkout "$WT" origin/main || exit 1
cd "$WT" && git sparse-checkout set desktop/agent signin/testdata >/dev/null && git checkout -q || exit 1
cd desktop/agent || exit 1
echo "== origin/main $(git rev-parse --short HEAD)"
echo "== baseline"
go test -count=1 -run 'TestBox|TestOpenBoxSealed' . > ${SCRATCH:?set SCRATCH to a big scratch disk}/guard-baseline.out 2>&1
if ! grep -q "^ok" ${SCRATCH:?set SCRATCH to a big scratch disk}/guard-baseline.out; then
  echo "BASELINE-FAILS: breaks would prove nothing"
  grep -E -- "--- FAIL|_test.go:[0-9]+:|^panic|timed out|cannot|undefined|^FAIL" ${SCRATCH:?set SCRATCH to a big scratch disk}/guard-baseline.out | head -30
  tail -15 ${SCRATCH:?set SCRATCH to a big scratch disk}/guard-baseline.out
  cd "$HOME/Workspace/yaver.io" && git worktree remove --force "$WT"; exit 1
fi
echo "baseline ok"
brk() { # name file python-old python-new
  local name=$1 f=$2 old=$3 new=$4
  cp "$f" "$f.good"
  python3 - "$f" "$old" "$new" <<'PY'
import sys
p,old,new=sys.argv[1:4]; s=open(p).read()
assert s.count(old)==1, ("not unique", old, s.count(old))
open(p,"w").write(s.replace(old,new))
PY
  [ $? -eq 0 ] || { echo "BREAK-SETUP-FAILED $name"; mv "$f.good" "$f"; return; }
  out=$(go test -count=1 -run 'TestBox|TestOpenBoxSealed' . 2>&1)
  if ! echo "$out" | grep -q -- "--- FAIL"; then echo "STILL-PASSES $name   <-- no named test fails: $(echo "$out" | tail -2 | tr "\n" " ")"; else echo "FAILS-AS-WANTED $name: $(echo "$out" | grep -E -- '--- FAIL' | head -3 | tr '\n' ' ')"; fi
  mv "$f.good" "$f"
}
brk grant-signature box_grant.go 'ed25519.PublicKeySize && ed25519.Verify(k, signed, sig)' 'ed25519.PublicKeySize && true'
brk local-no-auth-on-box httpserver.go 'if !isYaverBox() && (remoteIP == "127.0.0.1"' 'if (remoteIP == "127.0.0.1"'
brk tunnel-signin-refused httpserver.go 'if isYaverBox() && boxCameThroughTunnel(r) {' 'if false && boxCameThroughTunnel(r) {'
brk remote-route-check httpserver.go 'if !isYaverBox() || !boxRemoteMay(who.role, r.Method, r.URL.Path) {' 'if false {'
brk local-trust-on-box httpserver.go '	if isYaverBox() {
		return false
	}
	if r.Header.Get("X-Forwarded-For") != "" {' '	if false {
		return false
	}
	if r.Header.Get("X-Forwarded-For") != "" {'
echo "== restored"; git status --short | head; go test -count=1 -run 'TestBox|TestOpenBoxSealed' . 2>&1 | tail -1
cd "$HOME/Workspace/yaver.io" && git worktree remove --force "$WT"
echo "== done"
