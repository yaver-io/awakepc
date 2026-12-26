#!/bin/bash
export GOGC=50 GOCACHE=${SCRATCH:?set SCRATCH to a big scratch disk}/gocache GOTMPDIR=${SCRATCH:?set SCRATCH to a big scratch disk}/tmp GOFLAGS=-p=2
cd "${AGENT_DIR:-$HOME/yaver-cleanup-1226/desktop/agent}" || exit 1
cp main.go ${SCRATCH:?set SCRATCH to a big scratch disk}/main.go.good
python3 - <<'PY'
s=open("main.go").read()
old="\tif !isYaverBox() {\n\t\tchatBot.Start(ctx)\n\t}"
assert s.count(old)==1
s=s.replace(old,"\tchatBot.Start(ctx)")
open("main.go","w").write(s)
PY
echo "== guard broken (chatBot.Start unguarded):"
go test -count=1 -run TestBoxServeStartsNoOldProduct . 2>&1 | tail -8
cp ${SCRATCH:?set SCRATCH to a big scratch disk}/main.go.good main.go
echo "== restored:"
go test -count=1 -run TestBoxServeStartsNoOldProduct . 2>&1 | tail -4
