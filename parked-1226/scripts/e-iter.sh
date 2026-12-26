#!/bin/bash
# One step-E iteration on the scratch copy: compile with all errors; if it compiles, run deadcode.
D=${SCRATCH:?set SCRATCH to a big scratch disk}
export GOGC=50 GOCACHE=$D/gocache GOTMPDIR=$D/tmp GOFLAGS=-p=2 GOPROXY=off GOTOOLCHAIN=local
mkdir -p $D/bin $D/tmp
if [ ! -x $D/bin/deadcode ]; then
  echo "== building deadcode from the module cache"
  T=$D/tools-src; rm -rf $T; cp -R "$HOME/go/pkg/mod/golang.org/x/tools@v0.50.0" $T && chmod -R u+w $T
  (cd $T && GOFLAGS=-mod=mod go build -o $D/bin/deadcode ./cmd/deadcode) 2>&1 | tail -15
  rm -rf $T
fi
cd $D/e-work/agent || exit 1
echo "== go build (all errors)"
go build -gcflags=-e -o /dev/null . > $D/e-build.out 2>&1; rc=$?
grep -c "" $D/e-build.out; head -400 $D/e-build.out
[ $rc -eq 0 ] || { echo "== build rc=$rc"; exit 1; }
echo "== deadcode"
[ -x $D/bin/deadcode ] || { echo "no deadcode tool"; exit 1; }
$D/bin/deadcode -filter 'yaver-io/agent' . > $D/e-dead.out 2>&1; echo "deadcode rc=$? lines=$(wc -l < $D/e-dead.out)"
head -5 $D/e-dead.out
