#!/bin/sh
# §6.3 label half, end to end: a real pending update (the app's own feed) makes the updater run the
# pre-quit chain, and the hook must write one `interrupted` note per open run before the app quits.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"; LIVE="$H/live/Orca.app"
PROJ="$H/projects/acceptance"; P="$H/profile-label4"; PORT=9463
OUT="$H/results/$(date +%Y%m%d-%H%M%S)-label"; mkdir -p "$OUT"; echo "$OUT" > "$H/run/out-label"
log() { echo "[$(date +%T)] $*"; }
alive() { kill -0 "$1" 2>/dev/null && echo yes || echo no; }
for p in $(pgrep -f "MacOS/Orca --user-data-dir=${H}"); do kill "$p" 2>/dev/null; done
for p in $(pgrep -f "cdp/launch-worker.mjs"); do kill -9 "$p" 2>/dev/null; done
sleep 3
for p in $(pgrep -f "MacOS/Orca --user-data-dir=${H}"); do kill -9 "$p" 2>/dev/null; done
for p in $(pgrep -f "Orca Helper.*daemon-entry.js"); do kill -9 "$p" 2>/dev/null; done
for p in $(pgrep -f "acceptance/bin/claude"); do kill -9 "$p" 2>/dev/null; done
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
rm -rf "$P"; mkdir -p "$P"; rm -f "$H/claude.log" "$H/run/worker-pid"
log "out=$OUT"
( export ORCA_USER_DATA_PATH="$P"; cd "$PROJ" && open --stdout "$H/run/app-label.log" --stderr "$H/run/app-label.log" -n -a "$LIVE" --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null & )
"$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { log "no page"; exit 1; }
log "page up"; sleep 8
runexpr() { echo "$1" > "$2.expr"; rm -f "$2" "$2.tmp"; ( "$NODE" "$H/cdp/drive.mjs" $PORT expr "$2.expr" > "$2.tmp" 2>&1 ) & q=$!; i=0; while [ $i -lt 60 ]; do [ -s "$2.tmp" ] && break; sleep 1; i=$((i+1)); done; kill $q 2>/dev/null; if "$NODE" -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$2.tmp" 2>/dev/null; then mv "$2.tmp" "$2"; else log "call failed: $(head -c 140 "$2.tmp" 2>/dev/null)"; return 1; fi }
runexpr "$(cat $H/setup-workspace.js)" "$OUT/workspace.json"
KEY=$("$NODE" -e "try{const j=JSON.parse(require('fs').readFileSync('$OUT/workspace.json','utf8'));process.stdout.write(j.key||'')}catch{process.stdout.write('')}")
log "workspace=$KEY"; [ -n "$KEY" ] || { cat "$OUT/workspace.json"; exit 1; }
i=0; while [ $i -lt 60 ]; do ps -axo command= | grep -q "Orca Helper.*daemon-entry.js" && break; sleep 1; i=$((i+1)); done
D=$(ps -axo pid=,command= | grep "Orca Helper.*daemon-entry.js" | grep "$P" | awk '{print $1}' | head -1)
RUN="label-$(date +%Y%m%d-%H%M%S)"
i=0; while [ ! -s "$P/daemon/daemon-v55.token" ] && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done
nohup "$NODE" "$H/cdp/launch-worker.mjs" "$P" "$RUN" "$PROJ" "$H/claude.log" "$OUT" >"$OUT/worker.json" 2>"$OUT/worker.err" </dev/null &
L=$!
i=0; while [ ! -s "$OUT/worker-pid" ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done
W=$(cat "$OUT/worker-pid" 2>/dev/null); log "daemon=$D worker=$W run=$RUN"
RECIPE="{\"agentCommand\":\"$PROJ/bin/claude --permission-mode acceptEdits\",\"agentArgs\":\"--permission-mode acceptEdits\",\"agentEnv\":{\"ORCA_STEWARD_RUN\":\"$RUN\"},\"providerSessionId\":\"label-session\",\"cwd\":\"$PROJ\"}"
"$NODE" "$H/seed-run2.mjs" "$P/steward-ledger.db" "$KEY" "$RUN" "acceptance-$RUN" "$RECIPE" > "$OUT/seed.json"
log "seeded: $(head -c 200 "$OUT/seed.json")"
"$NODE" "$H/cdp/ledger-read.mjs" "$P/steward-ledger.db" "$OUT/before.json" "$RUN" > "$OUT/before.line"; log "before: $(head -c 200 "$OUT/before.line")"
sleep 3
log "updater: pinned check"
runexpr 'return await window.api.updater.check({ channel: "stable", targetTag: "v1.4.282", ignoreUpdateDelay: true })' "$OUT/check.json"
state=""
i=0; while [ $i -lt 180 ]; do
  runexpr 'return await window.api.updater.getStatus()' "$OUT/status.json"
  state=$(tr -d '\n' < "$OUT/status.json" | sed -n 's/.*"state":"\([a-z-]*\)".*/\1/p')
  log "status=$state $(head -c 140 "$OUT/status.json")"
  case "$state" in available|downloaded|downloading|error) break;; esac
  sleep 5; i=$((i+5))
done
if [ "$state" = "available" ]; then
  log "updater: download"
  runexpr 'await window.api.updater.download(); return await window.api.updater.getStatus()' "$OUT/download.json"
  i=0; while [ $i -lt 300 ]; do
    runexpr 'return await window.api.updater.getStatus()' "$OUT/status.json"
    state=$(tr -d '\n' < "$OUT/status.json" | sed -n 's/.*"state":"\([a-z-]*\)".*/\1/p')
    log "status=$state $(head -c 140 "$OUT/status.json")"
    # The label only needs a status that carries a version; stop as soon as the download has one.
    case "$state" in downloading|downloaded|error) break;; esac
    sleep 10; i=$((i+10))
  done
fi
echo "$state" > "$OUT/final-state.txt"
case "$state" in downloading|downloaded) ;; *) log "no version-carrying status (state=$state); stopping"; exit 0;; esac
APID=$(pgrep -f "MacOS/Orca --user-data-dir=$P " | head -1)
log "quitAndInstall (app=$APID daemon=$D worker=$W)"
echo 'await window.api.updater.quitAndInstall(); return "called"' > "$OUT/qi.expr"
( "$NODE" "$H/cdp/drive.mjs" $PORT expr "$OUT/qi.expr" > "$OUT/quit-install.json" 2>&1 ) &
i=0; while [ $i -lt 90 ]; do [ "$(alive $APID)" = "no" ] && break; sleep 2; i=$((i+2)); done
log "after quitAndInstall: app=$(alive $APID) daemon=$(alive $D) worker=$(alive $W)"
"$NODE" "$H/cdp/ledger-read.mjs" "$P/steward-ledger.db" "$OUT/after.json" "$RUN" > "$OUT/after.line"; log "after: $(head -c 300 "$OUT/after.line")"
echo "-- project events:"; "$NODE" -e "
const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('$P/steward-ledger.db',{readOnly:true});
console.log(JSON.stringify(db.prepare('SELECT kind,payload FROM steward_project_events').all()));db.close();
" | head -c 600; echo
echo "-- marketplace log lines:"; grep -iE "quit_and_install|pre_quit|updater" "$H/run/app-label.log" | tail -8 | cut -c1-160
log "done"
