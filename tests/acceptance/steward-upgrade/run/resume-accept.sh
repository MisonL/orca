#!/bin/sh
# The interrupted-run path: a run whose PTY is gone must come back through the recorded recipe with
# exactly one added --resume, inside its recorded workspace (the desktop's recovery spawn).
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"; A="$H/Orca-old.app"
PROJ="$H/projects/acceptance"; P="$H/profile-resume"; PORT=9459
OUT="$H/results/$(date +%Y%m%d-%H%M%S)-resume"; mkdir -p "$OUT"; echo "$OUT" > "$H/run/out-resume"
echo "[$(date +%T)] out=$OUT"
alive() { kill -0 "$1" 2>/dev/null && echo yes || echo no; }
dpid() { ps -axo pid=,command= | grep "Orca Helper.*daemon-entry.js" | grep -v grep | grep "$P" | awk '{print $1}' | head -1; }
for p in $(pgrep -f "profile-resume"); do kill -9 "$p" 2>/dev/null; done
for p in $(pgrep -f "cdp/launch-worker.mjs"); do kill -9 "$p" 2>/dev/null; done
sleep 2
rm -rf "$P"; mkdir -p "$P"; rm -f "$H/claude.log" "$H/run/worker-pid"
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
boot() {
  ( export ORCA_USER_DATA_PATH="$P"; cd "$PROJ" && open --stdout "$H/run/app-r$1.log" --stderr "$H/run/app-r$1.log" -n -a "$A" \
      --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null & )
  "$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { echo "no page ($1)"; return 1; }
}
boot 1 || exit 1
sleep 8
echo "[$(date +%T)] page up; creating a folder workspace"
( "$NODE" "$H/cdp/drive.mjs" $PORT expr "$H/setup-workspace.js" > "$OUT/workspace.json" 2>&1 ) & S=$!
i=0; while [ $i -lt 40 ]; do [ -s "$OUT/workspace.json" ] && break; sleep 1; i=$((i+1)); done
sleep 1; kill $S 2>/dev/null
cat "$OUT/workspace.json"; echo
KEY=$("$NODE" -e "const j=JSON.parse(require('fs').readFileSync('$OUT/workspace.json','utf8'));process.stdout.write(j.key||'')")
echo "workspaceKey=$KEY"
[ -n "$KEY" ] || { echo "no workspace"; exit 1; }
i=0; while [ $i -lt 60 ]; do [ -n "$(dpid)" ] && break; sleep 1; i=$((i+1)); done
D1=$(dpid); RUN="resume-$(date +%Y%m%d-%H%M%S)"
echo "[$(date +%T)] daemon=$D1 run=$RUN"
i=0; while [ ! -s "$P/daemon/daemon-v55.token" ] && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done
nohup "$NODE" "$H/cdp/launch-worker.mjs" "$P" "$RUN" "$PROJ" "$H/claude.log" "$OUT" >"$OUT/worker.json" 2>"$OUT/worker.err" </dev/null &
L=$!; echo $L > "$H/run/launcher1"
i=0; while [ ! -s "$OUT/worker-pid" ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done
W=$(cat "$OUT/worker-pid" 2>/dev/null); echo "worker=$W"
CMD="$PROJ/bin/claude"
RECIPE="{\"agentCommand\":\"$CMD --permission-mode acceptEdits\",\"agentArgs\":\"--permission-mode acceptEdits\",\"agentEnv\":{\"ORCA_STEWARD_RUN\":\"$RUN\",\"ORCA_STEWARD_TASK\":\"acceptance-task-$RUN\"},\"providerSessionId\":\"stub-session-123\",\"cwd\":\"$PROJ\"}"
"$NODE" "$H/seed-run2.mjs" "$P/steward-ledger.db" "$KEY" "$RUN" "acceptance-$RUN" "$RECIPE" > "$OUT/seed.json"
cat "$OUT/seed.json"; echo
"$NODE" "$H/cdp/ledger-read.mjs" "$P/steward-ledger.db" "$OUT/before.json" "$RUN" > "$OUT/before.line"; cat "$OUT/before.line"; echo
sleep 3
echo "[$(date +%T)] kill the daemon and the launcher: the PTY is gone (the window shape's loss)"
for p in $(pgrep -f "Orca Helper.*daemon-entry.js"); do kill -9 "$p" 2>/dev/null; done
kill -9 "$L" 2>/dev/null; kill -9 "$W" 2>/dev/null
sleep 3
echo "after loss: daemon=$(alive $D1) worker=$(alive $W)"
echo "[$(date +%T)] quit the app"
APID=$(pgrep -f "$A/Contents/MacOS/Orca --user-data-dir=$P " | head -1)
osascript -e 'with timeout of 60 seconds' -e 'tell application "Orca" to quit' -e 'end timeout' 2>"$OUT/quit.err" && echo quit-accepted || echo "quit-failed: $(cat "$OUT/quit.err")"
sleep 5
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
echo "[$(date +%T)] relaunch the app; boot recovery must plan a resume"
boot 2 || exit 1
i=0; while [ $i -lt 90 ]; do
  "$NODE" "$H/cdp/ledger-read.mjs" "$P/steward-ledger.db" "$OUT/after.json" "$RUN" > "$OUT/after.line" 2>/dev/null
  grep -q '"recovery"' "$OUT/after.line" && break
  sleep 2; i=$((i+2))
done
cat "$OUT/after.line"; echo
sleep 5
"$NODE" "$H/cdp/ledger-read.mjs" "$P/steward-ledger.db" "$OUT/after2.json" "$RUN" > "$OUT/after2.line"; cat "$OUT/after2.line"; echo
echo "-- stub log (last 4):"; tail -4 "$H/claude.log"
echo "-- app-r2 recovery lines:"; grep -iE "steward|recovery|resume" "$H/run/app-r2.log" | tail -8 | cut -c1-170
echo "-- view:"; ( "$NODE" "$H/cdp/drive.mjs" $PORT steward-runs > "$OUT/view.json" 2>&1 ) & VP=$!; sleep 30; kill $VP 2>/dev/null; head -c 400 "$OUT/view.json"
echo; echo "[$(date +%T)] done"
