#!/bin/sh
# §6.3 default shape (orca serve / orcad): the supervisor stops and restarts the host; the daemon
# and the worker belong to neither process and must survive both.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"; B="$H/Orca-old.app/Contents/MacOS/Orca"
PROJ="$H/projects/acceptance"; P="$H/profile-serve"
OUT="$H/results/$(date +%Y%m%d-%H%M%S)-serve"; mkdir -p "$OUT"; echo "$OUT" > "$H/run/out-serve"
echo "[$(date +%T)] out=$OUT"
alive() { kill -0 "$1" 2>/dev/null && echo yes || echo no; }
dpid() { ps -axo pid=,command= | grep "Orca-old.app/Contents/Frameworks.*daemon-entry.js\|daemon-entry.js" | grep -v grep | grep "$P" | awk '{print $1}' | head -1; }
for p in $(pgrep -f "profile-serve"); do kill -9 "$p" 2>/dev/null; done
for p in $(pgrep -f "cdp/launch-worker.mjs"); do kill -9 "$p" 2>/dev/null; done
sleep 2
rm -rf "$P"; mkdir -p "$P"; rm -f "$H/claude.log" "$H/run/worker-pid"
start_serve() {
  ORCA_USER_DATA_PATH="$P" nohup "$B" --serve --serve-port=7801 --serve-no-pairing \
    --user-data-dir="$P" >> "$OUT/serve.log" 2>&1 &
  echo $! > "$OUT/serve.pid"
  i=0; while [ $i -lt 60 ]; do grep -q "Orca server ready" "$OUT/serve.log" 2>/dev/null && break; sleep 1; i=$((i+1)); done
}
echo "[$(date +%T)] start serve #1"
start_serve
S1=$(cat "$OUT/serve.pid"); echo "serve=$S1"
sleep 3
D1=$(dpid); echo "daemon=$D1"
[ -n "$D1" ] || { echo "no daemon"; tail -20 "$OUT/serve.log"; exit 1; }
RUN="serve-$(date +%Y%m%d-%H%M%S)"
i=0; while [ ! -s "$P/daemon/daemon-v55.token" ] && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done
nohup "$NODE" "$H/cdp/launch-worker.mjs" "$P" "$RUN" "$PROJ" "$H/claude.log" "$OUT" >"$OUT/worker.json" 2>"$OUT/worker.err" </dev/null &
L=$!; echo $L > "$H/run/launcher1"
i=0; while [ ! -s "$OUT/worker-pid" ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done
W=$(cat "$OUT/worker-pid" 2>/dev/null); echo "worker=$W"
[ -n "$W" ] || { echo "no worker"; head -c 400 "$OUT/worker.err"; exit 1; }
"$NODE" "$H/seed-run.mjs" "$P/steward-ledger.db" "repo:acceptance::$PROJ" "$RUN" "acceptance-$RUN" > "$OUT/seed.json"
"$NODE" "$H/cdp/ledger-read.mjs" "$P/steward-ledger.db" "$OUT/before.json" "$RUN" > "$OUT/before.line"
sleep 5
echo "[$(date +%T)] SIGTERM serve (supervisor restart path)"
kill "$S1" 2>/dev/null
i=0; while [ $i -lt 40 ]; do [ "$(alive $S1)" = "no" ] && break; sleep 1; i=$((i+1)); done
echo "after stop: serve=$(alive $S1) daemon=$(alive $D1) worker=$(alive $W)"
sleep 3
echo "[$(date +%T)] start serve #2"
start_serve
S2=$(cat "$OUT/serve.pid"); sleep 8
D2=$(dpid)
echo "serve2=$S2 daemon=$D2 (was $D1) samePid=$([ "$D1" = "$D2" ] && echo yes || echo no) worker=$(alive $W)"
"$NODE" "$H/cdp/proc-state.mjs" "$W" "$RUN" "$P/steward-ledger.db" "$OUT/after.json" || true
"$NODE" "$H/cdp/daemon-sessions.mjs" "$P" > "$OUT/sessions.json" 2>&1 || true
echo "-- serve log recovery/steward lines:"
grep -iE "steward|recovery|resume|daemon" "$OUT/serve.log" | tail -8 | cut -c1-160
echo "[$(date +%T)] done"
