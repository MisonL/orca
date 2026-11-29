#!/bin/sh
# Does a daemon session survive with no clients at all? Boot v1 + a worker, then close the worker's
# control connection (the launcher stands in for the app's own socket) and watch the session.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"; A="$H/Orca-old.app"
P="$H/profile"; PROJECT="$H/projects/acceptance"; PORT=9455
OUT="$H/results/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$OUT"; echo "$OUT" > "$H/run/out"
echo "[$(date +%T)] out=$OUT"
alive() { kill -0 "$1" 2>/dev/null && echo yes || echo no; }
pkill -f "$A/Contents/" 2>/dev/null || true
sleep 2; pkill -9 -f "$A/Contents/" 2>/dev/null || true
pkill -f "launch-worker.mjs" 2>/dev/null || true
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
rm -rf "$P"; mkdir -p "$P"; rm -f "$H/claude.log" "$H/run/worker-pid"
(
  export ORCA_USER_DATA_PATH="$P"; export PATH="$PROJECT/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  cd "$PROJECT" && open --stdout "$H/run/app-cl.log" --stderr "$H/run/app-cl.log" -n -a "$A" \
    --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null &
)
"$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { echo "no page"; exit 1; }
i=0; while [ $i -lt 60 ]; do ps -axo command= | grep -q "daemon-entry.js" && break; sleep 1; i=$((i+1)); done
sleep 2
D=$(ps -axo pid=,command= | grep "daemon-entry.js" | grep -v grep | awk '{print $1}' | head -1)
RUN="cli-$(date +%Y%m%d-%H%M%S)"
echo "[$(date +%T)] daemon=$D run=$RUN"
i=0; while [ ! -s "$P/daemon/daemon-v55.token" ] && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done
nohup "$NODE" "$H/cdp/launch-worker.mjs" "$P" "$RUN" "$PROJECT" "$H/claude.log" "$OUT" >"$OUT/worker.json" 2>"$OUT/worker.err" </dev/null &
L=$!; echo "launcher=$L"
i=0; while [ ! -s "$OUT/worker-pid" ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done
W=$(cat "$OUT/worker-pid" 2>/dev/null); echo "worker=$W"
sleep 5
echo "[$(date +%T)] close the only client (launcher $L): worker=$(alive $W)"
kill "$L" 2>/dev/null
sleep 10
echo "[$(date +%T)] clientless+10s: worker=$(alive $W) daemon=$(alive $D)"
"$NODE" "$H/cdp/daemon-sessions.mjs" "$P" 2>&1 | head -c 600; echo
echo "-- daemon.log:"; tail -4 "$P/logs/daemon.log"
echo "[$(date +%T)] done"
