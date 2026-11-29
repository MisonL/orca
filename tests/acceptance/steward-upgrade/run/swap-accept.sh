#!/bin/sh
# Upgrade the way the installer does it: the bundle at ONE fixed path is replaced between the quit
# and the relaunch. Same worker, same daemon, same profile must survive it.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"; PROJ="$H/projects/acceptance"
P="$H/profile"; LIVE="$H/live/Orca.app"; PORT=9457
OUT="$H/results/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$OUT"; echo "$OUT" > "$H/run/out"
echo "[$(date +%T)] out=$OUT"
alive() { kill -0 "$1" 2>/dev/null && echo yes || echo no; }
dpid() { ps -axo pid=,command= | grep "daemon-entry.js" | grep -v grep | awk '{print $1}' | head -1; }
pkill -f "$LIVE/Contents/" 2>/dev/null || true
pkill -f "$H/Orca-old.app/Contents/" 2>/dev/null || true
pkill -f "$H/Orca-new.app/Contents/" 2>/dev/null || true
sleep 2
pkill -9 -f "$LIVE/Contents/" 2>/dev/null || true
for p in $(pgrep -f "cdp/launch-worker.mjs"); do kill -9 "$p" 2>/dev/null; done
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
rm -rf "$P" "$H/live"; mkdir -p "$P" "$H/live"; rm -f "$H/claude.log" "$H/run/worker-pid"
cp -R "$H/Orca-old.app" "$LIVE"
codesign --force --deep --sign - "$LIVE" >/dev/null 2>&1 || true
shasum -a 256 "$LIVE/Contents/Resources/app.asar" | cut -c1-16 > "$OUT/v1-asar.sha"
echo "[$(date +%T)] v1 installed at $LIVE"
(
  export ORCA_USER_DATA_PATH="$P"; export PATH="$PROJ/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  cd "$PROJ" && open --stdout "$H/run/app-s1.log" --stderr "$H/run/app-s1.log" -n -a "$LIVE" \
    --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null &
)
"$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { echo "no v1 page"; tail -15 "$H/run/app-s1.log"; exit 1; }
i=0; while [ $i -lt 60 ]; do [ -n "$(dpid)" ] && break; sleep 1; i=$((i+1)); done
sleep 2
D1=$(dpid); APID=$(pgrep -f "$LIVE/Contents/MacOS/Orca --user-data-dir=$P " | head -1)
RUN="swap-$(date +%Y%m%d-%H%M%S)"
echo "[$(date +%T)] v1 up: daemon=$D1 app=$APID run=$RUN"
[ -n "$D1" ] && [ -n "$APID" ] || { echo "missing"; exit 1; }
i=0; while [ ! -s "$P/daemon/daemon-v55.token" ] && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done
nohup "$NODE" "$H/cdp/launch-worker.mjs" "$P" "$RUN" "$PROJ" "$H/claude.log" "$OUT" >"$OUT/worker.json" 2>"$OUT/worker.err" </dev/null &
L=$!; echo $L > "$H/run/launcher1"
i=0; while [ ! -s "$OUT/worker-pid" ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done
W=$(cat "$OUT/worker-pid" 2>/dev/null); echo "worker=$W"
[ -n "$W" ] || { echo "no worker"; head -c 400 "$OUT/worker.err"; exit 1; }
"$NODE" "$H/seed-run.mjs" "$P/steward-ledger.db" "repo:acceptance::$PROJ" "$RUN" "acceptance-$RUN" > "$OUT/seed.json"
echo "[$(date +%T)] quit v1 (AppleEvent)"
osascript -e 'with timeout of 60 seconds' -e 'tell application "Orca" to quit' -e 'end timeout' 2>"$OUT/quit.err" && echo quit-accepted || echo "quit-failed: $(cat "$OUT/quit.err")"
i=0; while [ $i -lt 30 ]; do [ "$(alive $APID)" = "no" ] && break; sleep 1; i=$((i+1)); done
echo "[$(date +%T)] after quit: app=$(alive $APID) daemon=$(alive $D1) worker=$(alive $W)"
echo "[$(date +%T)] replace bundle at $LIVE with the new build"
# The ad-hoc-signed builds have no stable code identity, so the keychain item created by v1's
# binary would prompt v2's main thread into a Security-framework wait. The real signed build keeps
# access by team ID; here the item must go before the new binary starts.
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
rm -rf "$LIVE"
cp -R "$H/Orca-new.app" "$LIVE"
codesign --force --deep --sign - "$LIVE" >/dev/null 2>&1 || true
shasum -a 256 "$LIVE/Contents/Resources/app.asar" | cut -c1-16 > "$OUT/v2-asar.sha"
echo "asar v1=$(cat "$OUT/v1-asar.sha") v2=$(cat "$OUT/v2-asar.sha")"
(
  export ORCA_USER_DATA_PATH="$P"; export PATH="$PROJ/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  cd "$PROJ" && open --stdout "$H/run/app-s2.log" --stderr "$H/run/app-s2.log" -n -a "$LIVE" \
    --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null &
)
sleep 5
"$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { echo "no v2 page"; tail -15 "$H/run/app-s2.log"; exit 1; }
sleep 10
D2=$(dpid)
echo "[$(date +%T)] v2 up: daemon=$D2 (v1=$D1) samePid=$([ "$D1" = "$D2" ] && echo yes || echo no) worker=$(alive $W)"
"$NODE" "$H/cdp/proc-state.mjs" "$W" "$RUN" "$P/steward-ledger.db" "$OUT/after.json" || true
echo "-- view:"
( "$NODE" "$H/cdp/drive.mjs" $PORT steward-runs > "$OUT/view.json" 2>&1; echo " view-rc=$?" >> "$OUT/view.json" ) &
VP=$!; sleep 40; kill $VP 2>/dev/null
head -c 300 "$OUT/view.json"; echo
echo "-- app-s2.log daemon lines:"
grep -E "\[daemon\]|Preserving|stale|respawn" "$H/run/app-s2.log" | tail -5
echo "[$(date +%T)] done"
