#!/bin/sh
# Is v1's renderer view answering? Boot with a fresh profile and ask only that.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"; A="$H/Orca-old.app"
P="$H/profile"; PROJECT="$H/projects/acceptance"; PORT=9456; OUT="$H/run"
pkill -f "$A/Contents/" 2>/dev/null || true
sleep 2; pkill -9 -f "$A/Contents/" 2>/dev/null || true
pkill -f "launch-worker.mjs" 2>/dev/null || true
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
rm -rf "$P"; mkdir -p "$P"
(
  export ORCA_USER_DATA_PATH="$P"; export PATH="$PROJECT/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  cd "$PROJECT" && open --stdout "$H/run/app-vc.log" --stderr "$H/run/app-vc.log" -n -a "$A" \
    --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null &
)
"$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { echo "no page"; exit 1; }
echo "[$(date +%T)] page up; asking the view:"
( "$NODE" "$H/cdp/drive.mjs" $PORT steward-runs > "$OUT/vc.json" 2>&1; echo "drive-rc=$?" >> "$OUT/vc.json" ) &
DP=$!
sleep 30; kill $DP 2>/dev/null
cat "$OUT/vc.json" | head -c 400; echo
echo "[$(date +%T)] done"
