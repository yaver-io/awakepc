#!/bin/bash
set -u
export GOCACHE=${SCRATCH:?set SCRATCH to a big scratch disk}/gocache GOTMPDIR=${SCRATCH:?set SCRATCH to a big scratch disk}/gotmp GOGC=50 GOFLAGS=-p=2
cd "${AGENT_DIR:-$HOME/yaver-cleanup-1226/desktop/agent}" || exit 1
f=auth_desktop_listener.go
for pair in 'subtle.ConstantTimeCompare([]byte(got), []byte(state)) != 1|false' 'origin := r.Header.Get("Origin"); origin != siteOrigin|origin := r.Header.Get("Origin"); false && origin != siteOrigin' 'if r.URL.RawQuery != "" {|if false {'; do
  old=${pair%%|*}; new=${pair#*|}
  cp $f $f.good
  python3 -c 'import sys;p,o,n=sys.argv[1:];s=open(p).read();assert s.count(o)==1,o;open(p,"w").write(s.replace(o,n))' $f "$old" "$new" || { mv $f.good $f; echo "SETUP-FAILED $old"; continue; }
  out=$(go test -count=1 -run TestAuthDesktop . 2>&1)
  if echo "$out" | grep -q "^ok"; then echo "STILL-PASSES: $old"; else echo "FAILS-AS-WANTED: $old -> $(echo "$out" | grep -E -- '--- FAIL|got [0-9]' | head -2 | tr '\n' ' ')"; fi
  mv $f.good $f
done
echo "== restored"; go test -count=1 -run TestAuthDesktop . 2>&1 | tail -1
