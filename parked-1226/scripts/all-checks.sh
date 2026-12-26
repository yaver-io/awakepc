#!/bin/bash
D=${SCRATCH:?set SCRATCH to a big scratch disk}
echo "######## A: break the runServe guard"; bash $D/break-a.sh
echo "######## auth listener guard breaks"; bash $D/break-auth.sh
echo "######## agent check"; TESTRUN='TestBox|TestOpenBoxSealed|TestAutoTunnel|TestOutsideABox|TestKvm|TestKVM|TestCapture|TestAuth|TestRecover|TestPower|TestKeepUp|TestAI' bash $D/agent-check.sh
echo "######## guard breaks on origin/main"; bash $D/guard-breaks.sh
echo "######## backend"; bash $D/backend-check.sh
echo "######## web"; bash $D/web-check.sh
echo "######## end"
