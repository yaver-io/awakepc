#!/bin/bash
# Copies the scripts first, so they can be edited while this runs.
D=${SCRATCH:?set SCRATCH to a big scratch disk}; R=$D/run-$(date +%H%M%S); mkdir -p $R
cp $D/break-a.sh $D/break-auth.sh $D/agent-check.sh $D/guard-breaks.sh $D/signin-check.sh $R/
rm -rf $D/agent-snap && mkdir -p $D/agent-snap
rsync -a "$HOME/yaver-cleanup-1226/desktop/agent/" $D/agent-snap/
export AGENT_DIR=$D/agent-snap
echo "######## snapshot $(date +%H:%M:%S)"
echo "######## A: break the runServe guard"; bash $R/break-a.sh
echo "######## agent check"; bash $R/agent-check.sh
echo "######## guard breaks on origin/main"; bash $R/guard-breaks.sh
echo "######## signin"; bash $R/signin-check.sh
rm -rf $D/agent-snap $R
echo "######## end"
