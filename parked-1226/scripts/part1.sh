#!/bin/bash
D=${SCRATCH:?set SCRATCH to a big scratch disk}
# Test a copy, so the live tree can be edited while this runs.
rm -rf $D/agent-snap && mkdir -p $D/agent-snap
rsync -a --exclude '.git' "$HOME/yaver-cleanup-1226/desktop/agent/" $D/agent-snap/
export AGENT_DIR=$D/agent-snap
echo "######## snapshot of the live tree taken $(date +%H:%M:%S)"
echo "######## A: break the runServe guard"; bash $D/break-a.sh
echo "######## auth listener guard breaks"; bash $D/break-auth.sh
echo "######## agent check"; bash $D/agent-check.sh
echo "######## guard breaks on origin/main"; bash $D/guard-breaks.sh
rm -rf $D/agent-snap
echo "######## end"
