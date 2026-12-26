#!/bin/sh
# Every Node unit test, with the synthetic clips they need (made once, then reused).
# usage: sh test/unit.sh [folder for the clips]   — stops at the first failure
set -e
cd "$(dirname "$0")/.."
D=${1:-/tmp/macrocut-unit}; mkdir -p "$D"
[ -f "$D/hard.gray" ] || python3 test/make_hard.py "$D/hard" 640 360 150 30 >/dev/null
[ -f "$D/synth.gray" ] || python3 test/make_synth.py "$D/synth" >/dev/null
echo "== core";  node test/core.test.mjs "$D/hard"
echo "== misc";  node test/misc.test.mjs "$D/synth"
echo "== flow";  node test/flow.test.mjs "$D/hard"
for t in subject clipcfg match focus freeze look parts sound stopwatch stackscore band bestbits light expo; do echo "== $t"; node test/$t.test.mjs; done
echo "ALL UNIT TESTS PASSED"
