#!/bin/bash
# Every check of this board in one table: ./check.sh [folder with the two data sheets]. Under a minute. Builds nothing, routes nothing.
cd "$(dirname "$0")"; K=${KICAD_APP:-/Applications/KiCad/KiCad.app}/Contents; PY=$K/Frameworks/Python.framework/Versions/Current/bin/python3; CLI=$K/MacOS/kicad-cli; N=AWAKEPC_P4; F=0; T=$(mktemp -d)
step() { local name=$1; shift; "$@" >$T/o 2>$T/e; local r=$?; grep -v '^  open\|^$' $T/o; [ $r = 0 ] || { F=1; grep -v -i -e fontconfig -e swig $T/e | tail -3; }; R="$R$(printf '%-34s %s' "$name" $([ $r = 0 ] && echo PASS || echo FAIL))\n"; }
cp $N/$N.kicad_sch $N/$N.kicad_pcb $N/$N.kicad_pro $N/*-lib-table $T/; mkdir -p $T/$N; mv $T/$N.* $T/*-lib-table $T/$N/; ln -s "$PWD/parts.pretty" "$PWD/parts.kicad_sym" $T/
$CLI sch erc --format json -o $T/$N/erc.json $T/$N/$N.kicad_sch >/dev/null 2>&1; $CLI pcb drc --format json --schematic-parity --severity-all -o $T/$N/drc.json $T/$N/$N.kicad_pcb >/dev/null 2>&1
H=$PWD; step "ERC, DRC, open, parity" bash -c "cd $T && ERRS=8 python3 $H/report.py $N"
if [ -n "$1" ]; then step "pins against data sheets" python3 check_pins.py "$1/esp32p4_ds.pdf" "$1/tc358743_toshiba.pdf"; else R="${R}$(printf '%-34s %s' 'pins against data sheets' 'not run (give the folder)')\n"; fi
step "pair impedance" python3 sim/impedance.py
step "pairs, pins, parts on the board" $PY check_board.py $N
step "supplies, start-up, flashing" python3 sim/power.py
printf "\n$R"; rm -rf $T; exit $F
