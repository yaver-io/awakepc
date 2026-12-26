#!/bin/bash
# Box agent checks for the cleanup session.
export GOGC=50 GOCACHE=${SCRATCH:?set SCRATCH to a big scratch disk}/gocache GOTMPDIR=${SCRATCH:?set SCRATCH to a big scratch disk}/tmp GOFLAGS=-p=2
cd "${AGENT_DIR:-$HOME/yaver-cleanup-1226/desktop/agent}" || exit 1
set -o pipefail
echo "== go build ./..."; go build -o /dev/null ./... 2>&1 | tail -30 || exit 1
echo "== go vet ."; go vet . 2>&1 | tail -15
echo "== box tests"; go test -count=1 -run "${TESTRUN:-TestBox|TestOpenBoxSealed|TestAutoTunnel|TestOutsideABox|TestKvm|TestKVM|TestCapture|TestAuth|TestRecover|TestPower|TestKeepUp|TestAI}" . > ${SCRATCH:?set SCRATCH to a big scratch disk}/box-tests.out 2>&1; rc=$?; grep -E -- "--- FAIL|_test.go:[0-9]+:|^panic|^ok|^FAIL" ${SCRATCH:?set SCRATCH to a big scratch disk}/box-tests.out | head -40; [ $rc -eq 0 ] || exit 1
echo "== linux/arm64 build"; GOOS=linux GOARCH=arm64 go build -o /dev/null . 2>&1 | tail -15 || exit 1
echo "== ALL OK"
