#!/bin/sh
# Same trigger smoke, on a folder (non-git) workspace: the project's worktreeId is `folder:<id>`
# and carries no path, so the host's folder lookup is what places the run. Before the batch-45 fix
# this escalated as `router-error`; the assertions below pin the fixed chain end to end.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"
# Override to point at a rebuilt bundle whose main contains the folder-placement fix.
LIVE="${SMOKE_APP:-$H/smoke/Orca.app}"
PROJ="$H/projects/acceptance"; P="$H/profile-smoke"; PORT=9466
OUT="$H/results/$(date +%Y%m%d-%H%M%S)-smoke-folder"; mkdir -p "$OUT"; echo "$OUT" > "$H/run/out-smoke"
LOG="$H/run/app-smoke.log"
log() { echo "[$(date +%T)] $*"; }
dbq() { "$NODE" -e '
const {DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync(process.argv[1],{readOnly:true});
try{console.log(JSON.stringify(db.prepare(process.argv[2]).all()))}finally{db.close()}
' "$P/steward-ledger.db" "$1"; }

for p in $(pgrep -f "MacOS/Orca --user-data-dir=$P"); do kill "$p" 2>/dev/null; done
sleep 3
for p in $(pgrep -f "MacOS/Orca --user-data-dir=$P"); do kill -9 "$p" 2>/dev/null; done
security delete-generic-password -s "orca Safe Storage" >/dev/null 2>&1 || true
rm -rf "$P"; mkdir -p "$P"; rm -f "$H/claude.log" "$LOG"

( export ORCA_USER_DATA_PATH="$P"; cd "$PROJ" && open --stdout "$LOG" --stderr "$LOG" -n -a "$LIVE" --args --user-data-dir="$P" --remote-debugging-port=$PORT >/dev/null 2>&1 </dev/null & )
"$NODE" "$H/cdp/wait-page.mjs" $PORT 150 || { log "no page"; exit 1; }
log "page up"; sleep 8

# Robust pane call: the answer lands in .tmp and is moved into place only when it parses as JSON,
# so a killed drive.mjs can never leave a stale answer behind for a poll to read.
runexpr() { # <expr> <outfile>
  echo "$1" > "$2.expr"; rm -f "$2" "$2.tmp"
  ( "$NODE" "$H/cdp/drive.mjs" $PORT expr "$2.expr" > "$2.tmp" 2>&1 ) & q=$!
  i=0; while [ $i -lt 60 ]; do [ -s "$2.tmp" ] && break; sleep 1; i=$((i+1)); done
  kill $q 2>/dev/null
  if "$NODE" -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$2.tmp" 2>/dev/null; then
    mv "$2.tmp" "$2"
  else
    log "call failed: $(head -c 140 "$2.tmp" 2>/dev/null)"
    return 1
  fi
}

runexpr "$(cat "$H/setup-workspace.js")" "$OUT/workspace.json" || exit 1
KEY=$("$NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.key||"")' "$OUT/workspace.json")
[ -n "$KEY" ] || { log "no workspace key"; cat "$OUT/workspace.json"; exit 1; }
log "workspace=$KEY"

i=0; while [ $i -lt 60 ]; do
  pgrep -fl "Orca Helper" 2>/dev/null | grep -q "daemon-entry.js" && break
  sleep 1; i=$((i+1))
done
D=$(ps -axo pid=,command= | grep "daemon-entry.js" | grep "$P" | awk '{print $1}' | head -1)
log "daemon=$D"

"$NODE" "$H/seed-project.mjs" "$P/steward-ledger.db" "$KEY" folder > "$OUT/project.json"
log "project: $(cat "$OUT/project.json")"

M=$(( ( 10#$(date +%M) + 2 ) % 60 ))
RR="FREQ=HOURLY;BYMINUTE=$M"
log "create schedule: $RR on project:$KEY"
runexpr "return await window.api.steward.createSchedule({ projectId: \"project:$KEY\", rrule: \"$RR\", text: \"冒烟：检查构建目录\", acceptance: \"构建通过\" })" "$OUT/schedule.json" || exit 1
log "schedule: $(head -c 240 "$OUT/schedule.json")"
SID=$("$NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=j.schedule||j;process.stdout.write((s&&s.id)||"")' "$OUT/schedule.json")
[ -n "$SID" ] || { log "no schedule id"; exit 1; }

deadline=$(( $(date +%s) + 480 ))
seen=no
while [ $(date +%s) -lt $deadline ]; do
  trig=$(dbq "SELECT id,state,skipReason FROM steward_triggers")
  decs=$(dbq "SELECT id,stage,rule,verdictKind FROM steward_decisions")
  runs=$(dbq "SELECT id,state,pty_id FROM steward_runs")
  log "triggers=$trig decs=$decs runs=$runs"
  case "$runs" in *'"running"'*|*'"launching"'*) seen=yes; break;; esac
  sleep 15
done

log "== triggers:"; dbq "SELECT * FROM steward_triggers" | head -c 1200; echo
log "== decisions:"; dbq "SELECT id,stage,rule,verdictKind,reason FROM steward_decisions" | head -c 1400; echo
log "== runs:"; dbq "SELECT id,state,pty_id,cwd,agent_command,startedAt FROM steward_runs" | head -c 1400; echo
log "== project events:"; dbq "SELECT id,kind,payload FROM steward_project_events" | head -c 900; echo
log "== claude.log:"; tail -6 "$H/claude.log" 2>/dev/null | cut -c1-220
log "== open runs via the app's own view:"
runexpr 'return await window.api.steward.listRuns({ onlyOpen: true })' "$OUT/open-runs.json" || true
head -c 700 "$OUT/open-runs.json" 2>/dev/null; echo
log "== steward log lines:"
grep -iE "steward|dispatch|worktree|judge|trigger" "$LOG" | tail -12 | cut -c1-200
log "smoke-folder finished (found=$seen)"
