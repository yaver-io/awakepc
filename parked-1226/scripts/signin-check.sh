#!/bin/bash
export GOCACHE=${SCRATCH:?set SCRATCH to a big scratch disk}/gocache GOTMPDIR=${SCRATCH:?set SCRATCH to a big scratch disk}/gotmp GOGC=50 GOFLAGS=-p=2
cd "$HOME/yaver-cleanup-1226/signin" || exit 1
echo "== vet"; go vet ./... 2>&1 | tail -10
echo "== test"; go test -count=1 ./... 2>&1 | tail -20
echo "== break: silence check"
cp boxstatus.go boxstatus.go.good
python3 -c 'p="boxstatus.go";s=open(p).read();o="> boxSilentAfter {";assert s.count(o)==1;open(p,"w").write(s.replace(o,"> boxSilentAfter && false {"))'
go test -count=1 -run TestBoxStatus . 2>&1 | grep -E "^(ok|FAIL|---)" | head -3
mv boxstatus.go.good boxstatus.go
echo "== break: late message overwrite"
cp boxstatus.go boxstatus.go.good
python3 -c 'p="boxstatus.go";s=open(p).read();o="old.BootID == st.BootID && st.Seq <= old.Seq";assert s.count(o)==1;open(p,"w").write(s.replace(o,"false"))'
go test -count=1 -run TestBoxStatus . 2>&1 | grep -E "^(ok|FAIL|---)" | head -3
mv boxstatus.go.good boxstatus.go
echo "== restored"; go test -count=1 -run TestBoxStatus . 2>&1 | tail -1
echo "== break: grant stop at zero"
cp server.go server.go.good
python3 -c 'p="server.go";s=open(p).read();o="now).LeftBytes <= 0 {";assert s.count(o)==1;open(p,"w").write(s.replace(o,"now).LeftBytes < -1 {"))'
go test -count=1 -run TestAllowance . 2>&1 | grep -E "^(ok|FAIL|---)" | head -3
mv server.go.good server.go
echo "== break: double count on repeat"
cp boxstatus.go boxstatus.go.good
python3 -c 'p="boxstatus.go";s=open(p).read();o="if kept && in.TunnelBytes != nil {";assert s.count(o)==1;open(p,"w").write(s.replace(o,"if in.TunnelBytes != nil {"))'
go test -count=1 -run TestAllowance . 2>&1 | grep -E "^(ok|FAIL|---)" | head -3
mv boxstatus.go.good boxstatus.go
echo "== break: use survives re-pair"
cp internal/store/store.go store.go.good
python3 -c 'p="internal/store/store.go";s=open(p).read();o="	if _, ok := tx.s.Use[boxID]; ok {\n		return\n	}\n	tx.s.Use[boxID] = &Use{StartedAt: now}";assert s.count(o)==1;open(p,"w").write(s.replace(o,"	tx.s.Use[boxID] = &Use{StartedAt: now}"))'
go test -count=1 -run TestAllowance . 2>&1 | grep -E "^(ok|FAIL|---)" | head -3
mv store.go.good internal/store/store.go
echo "== restored all"; go test -count=1 ./... 2>&1 | tail -2; git status --short .
