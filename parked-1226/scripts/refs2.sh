#!/bin/bash
# usage: refs2.sh listfile  (files to delete, one per line) -> "file: symbols" of kept files that use their top-level symbols
L=$1; S=$(mktemp); O=$(mktemp)
xargs grep -hoE "^func (\([^)]*\) )?[A-Za-z0-9_]+|^type [A-Za-z0-9_]+|^var [A-Za-z0-9_]+|^const [A-Za-z0-9_]+" < $L \
 | sed -E 's/^func \([^)]*\) /M /; s/^func //; s/^(type|var|const) //' | grep -v "^M " | sort -u | grep -vE '^(init|main)$' > $S
# also names inside var/const ( ... ) blocks
xargs awk '/^(var|const) \($/{b=1;next} b&&/^\)/{b=0} b&&/^\t[A-Za-z_]/{sub(/^\t/,"");split($0,a,/[ =,]/);print a[1]}' < $L | sort -u >> $S
sort -u $S -o $S
ls *.go | grep -vxF -f $L > $O
rg -w -o -f $S $(cat $O) 2>/dev/null | sort | uniq | awk -F: '{a[$1]=a[$1]" "$2} END{for(f in a) print f":"a[f]}' | sort
rm -f $S $O
