#!/bin/bash
# AwakePC box firmware:  ./fw.sh build | flash | log | test | all
# Compiling needs ESP-IDF 6.1. If it is on another machine: FW_HOST=name FW_DIR=/folder/there ./fw.sh build
# (FW_RUN = a program there that prepares ESP-IDF and runs the rest of its line; FW_LOG = its log)
cd "$(dirname "$0")" || exit 1; H=$PWD; R=$(cd ../../.. && pwd); B=${FW_BUILD:-$H/.build}; mkdir -p "$B"
NAME=AWAKEPC; REV=1; CHIP=esp32p4
say() { printf '%-58s %s\n' "$1" "$2"; }

port() {
  [ -n "$PORT" ] && { echo "$PORT"; return; }
  local p; p=$(ls /dev/cu.wchusbserial* /dev/cu.usbserial* /dev/cu.SLAB* /dev/cu.usbmodem* /dev/ttyUSB* /dev/ttyACM* 2>/dev/null | sort -u)
  case $(echo "$p" | grep -c .) in
    0) echo "No box found. Plug the cable into the box's USB-C marked POWER / SERVICE." >&2; return 1;;
    1) echo "$p";;
    *) echo "More than one port; choose one with PORT=... :" >&2; echo "$p" >&2; return 1;;
  esac
}
PYT() { for p in "$ESPPY" python3 "$HOME"/.platformio/penv/bin/python; do [ -n "$p" ] && "$p" -c 'import serial,esptool' 2>/dev/null && { echo "$p"; return; }; done; echo "Missing: python3 -m pip install esptool (it brings pyserial)" >&2; return 1; }

build() {
  if [ -n "$FW_HOST" ]; then
    rsync -a --delete --exclude .build --exclude test "$H/" "$FW_HOST:$FW_DIR/src/" || return 1
    ssh "$FW_HOST" "cd '$FW_DIR' && ESPKVM='$ESPKVM' bash src/esp/fetch.sh '$FW_DIR/tree' && cd tree && ${FW_RUN:-} idf.py -B build -D SDKCONFIG=build/sdkconfig -D 'SDKCONFIG_DEFAULTS=sdkconfig.defaults;awakepc.defaults' build" || return 1
    scp -q "$FW_HOST:$FW_DIR/tree/build/{espkvm.bin,flasher_args.json,flash_args,sdkconfig}" "$B/" && mkdir -p "$B"/{bootloader,partition_table} &&
    scp -q "$FW_HOST:$FW_DIR/tree/build/bootloader/bootloader.bin" "$B/bootloader/" && scp -q "$FW_HOST:$FW_DIR/tree/build/partition_table/partition-table.bin" "$B/partition_table/" && scp -q "$FW_HOST:$FW_DIR/tree/build/ota_data_initial.bin" "$B/"
  else
    command -v idf.py >/dev/null || { echo "ESP-IDF is not here. Start its export.sh first, or set FW_HOST and FW_DIR."; return 1; }
    bash esp/fetch.sh "$B/tree" && (cd "$B/tree" && idf.py -B "$B" -D SDKCONFIG="$B/sdkconfig" -D 'SDKCONFIG_DEFAULTS=sdkconfig.defaults;awakepc.defaults' build)
  fi && say "program $(cat esp/VERSION) for $NAME rev $REV" "$(wc -c < "$B/espkvm.bin" | tr -d ' ') bytes"
}

# What is on the board: it says so at every start.
identity() {
  "$1" - "$2" <<'P'
import serial,sys,time
s=serial.Serial(); s.port=sys.argv[1]; s.baudrate=115200; s.timeout=.2; s.dtr=False; s.rts=True; s.open()
time.sleep(.1); s.rts=False; end=time.time()+6
while time.time()<end:
    l=s.readline().decode('utf8','replace').strip()
    if l.startswith('PRODUCT='): print(l); break
P
}
flash() {
  [ -s "$B/flash_args" ] || { echo "Nothing built yet: ./fw.sh build"; return 1; }
  local p y is; p=$(port) && y=$(PYT) || return 1
  is=$(identity "$y" "$p"); echo "on the board: ${is:-nothing that says its name}"
  if [ "$FORCE" != 1 ]; then
    case "$is" in "PRODUCT=$NAME REV=$REV "*) ;; "") echo "A new board says nothing yet. If this is the $NAME board, run: FORCE=1 ./fw.sh flash"; return 1;;
      *) echo "This is another board; nothing was written."; return 1;; esac
  fi
  (cd "$B" && "$y" -m esptool --chip $CHIP -p "$p" -b 460800 write_flash @flash_args) || return 1
  is=$(identity "$y" "$p"); case "$is" in "PRODUCT=$NAME REV=$REV FW=$(cat "$H/esp/VERSION")") say "written and started: $is" PASS;; *) say "after writing the board says: ${is:-nothing}" FAIL; return 1;; esac
}
log() { local p y; p=$(port) && y=$(PYT) && "$y" -m serial.tools.miniterm --raw --dtr 0 --rts 0 "$p" 115200; }

tests() {
  local bad=0 I="-I${PREFIX:-/opt/homebrew}/include" L="-L${PREFIX:-/opt/homebrew}/lib" W="-std=c11 -g -fsanitize=address,undefined -D_GNU_SOURCE -D_DARWIN_C_SOURCE -Wall -Wextra -Werror -Icore"
  one() { local n=$1; shift; if "$@" > "$B/$n.log" 2>&1; then return 0; else bad=1; say "$n" "FAIL  ($B/$n.log)"; return 1; fi; }
  one "compile-core" cc $W $I $I/cjson core/*.c test/boxd.c $L -lsodium -lcjson -o "$B/boxd" && say "core compiles, no warning" PASS
  one "compile-parts" cc $W $I $I/cjson core/*.c test/parts_test.c $L -lsodium -lcjson -o "$B/parts" && one "update-and-network" "$B/parts" && say "update with power cuts, network choice" PASS
  one "pins" python3 test/pins.py && say "pins and settings = the board" PASS
  one "compile-relay" env GOFLAGS=-mod=readonly go -C "$R/relay" build -o "$B/relay" .
  mkdir -p "$B/phone"; for f in boxDirect boxRemote; do git show HEAD:./../../../mobile/src/lib/$f.ts > "$B/phone/$f.ts" || bad=1; done
  [ -n "$NACL" ] || { [ -d "$B/node_modules/tweetnacl" ] || npm install --silent --prefix "$B" tweetnacl@1.0.3 >/dev/null 2>&1; NACL=$B/node_modules/tweetnacl; }
  BOXD=$B/boxd RELAY=$B/relay PHONE=$B/phone REPO=$R NACL=$NACL node --no-warnings --experimental-strip-types --test --test-reporter=tap test/box.test.mts > "$B/box.log" 2>&1 || bad=1
  sed -nE 's/^ok [0-9]+ - (.*)/PASS\1/p; s/^not ok [0-9]+ - (.*)/FAIL\1/p' "$B/box.log" | while read -r l; do printf '%-100s %s\n' "${l:4}" "${l:0:4}"; done
  grep -q '^ok 1 ' "$B/box.log" || { bad=1; say "the tests did not run" "FAIL  ($B/box.log)"; }
  [ $bad = 0 ] && say "ALL" PASS || say "ALL" FAIL; return $bad
}
case "$1" in build) build;; flash) flash;; log) log;; test) tests;; all) tests && build && flash;; *) sed -n 2,4p "$0";; esac
