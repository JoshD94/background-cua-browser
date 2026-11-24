#!/usr/bin/env bash
# Gated: CfT first, then Brave itself, both headless with throwaway profiles.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
rc=0
BROWSER=cft "$here/headless-bg-test.sh" 2>&1 | tee cft.log; r=${PIPESTATUS[0]}; [ $r -ne 0 ] && rc=$r
[ $r -eq 75 ] && exit 75
BROWSER=brave WAIT_MIN=5 "$here/headless-bg-test.sh" 2>&1 | tee brave.log; r=${PIPESTATUS[0]}; [ $r -ne 0 ] && rc=$r
exit $rc
