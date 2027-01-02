#!/bin/bash
# Build the board: ./make.sh   (KiCad 10, Java, Freerouting 1.9.0). PLACE=1 stops after the placement check.
cd "$(dirname "$0")"; K=${KICAD_APP:-/Applications/KiCad/KiCad.app}/Contents; PY=$K/Frameworks/Python.framework/Versions/Current/bin/python3; CLI=$K/MacOS/kicad-cli
FR=${FREEROUTING_JAR:-$HOME/tools/freerouting-1.9.0.jar}; N=AWAKEPC_P4; T=$(mktemp -d); L=$T/log
$PY awakepc_p4.py 2>$L || { grep -v -i -e fontconfig -e swig $L | tail; exit 1; }
$CLI sch erc --format json -o $N/erc.json $N/$N.kicad_sch >/dev/null 2>&1
$PY route.py fanout $N 2>>$L || { grep -v -i -e fontconfig -e swig/python $L | tail -5; exit 1; }
if [ -z "$PLACE" ]; then
  $PY route.py export $N $T/b.dsn 2>>$L || { grep -v -i -e fontconfig -e swig/python $L | tail -5; exit 1; }
  for i in 1 2 3; do (cd $T && java -Xmx1500m -jar "$FR" -de b.dsn -do b.ses -mp ${PASSES:-40} -mt ${OPT:-0} >route.log 2>&1); [ -s $T/b.ses ] && break; done
  [ -s $T/b.ses ] || { echo "$N: router gave no result"; tail -5 $T/route.log; exit 1; }
  $PY route.py finish $N $T/b.ses 2>>$L || { grep -v -i -e fontconfig -e swig/python $L | tail -5; exit 1; }
fi
$CLI pcb drc --format json --schematic-parity --severity-all -o $N/drc.json $N/$N.kicad_pcb >/dev/null 2>&1
python3 report.py $N; R=$?; rm -rf $T; [ -n "$PLACE" ] && exit 0; [ $R = 0 ] || echo "$N: NOT CLEAN, do not use"; exit $R
