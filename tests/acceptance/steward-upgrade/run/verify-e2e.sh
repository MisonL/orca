#!/bin/sh
# §6.3 acceptance ②'s process-level half: the real `orca steward verify` against a real v8 ledger.
set -u
H="${ACCEPT_ROOT:-$HOME/accept}"; NODE="$H/node/v24/bin/node"
CLI="$H/Orca-old.app/Contents/Resources/app.asar.unpacked/out/cli/index.js"
D="$H/verify-e2e"; rm -rf "$D"; mkdir -p "$D/work" "$D/data"
L="$D/data/steward-ledger.db"
"$NODE" "$H/seed-v8.mjs" "$L" "$D/work" || exit 1
cd "$D/work" || exit 1
uv() { "$NODE" -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('$L');console.log('user_version='+db.prepare('PRAGMA user_version').get().user_version,'events='+db.prepare(\"SELECT COUNT(*) n FROM steward_events WHERE kind='command'\").get().n);db.close()"; }
run() { echo "-- verify $*"; ORCA_USER_DATA_PATH="$D/data" "$NODE" "$CLI" steward verify --run run1 -- "$@"; echo "rc=$?"; uv; }
migrate() { echo "-- migrate"; ORCA_USER_DATA_PATH="$D/data" "$NODE" "$CLI" steward migrate; echo "rc=$?"; uv; }
echo "[1] command succeeds"; run sleep 1
echo "[2] command exits 3: the CLI exits 3 and still records evidence"; run sh -c 'exit 3'
echo "[3] marker up: evidence missing, nothing written"
touch "$D/data/steward-ledger.migrating"; run true; rm -f "$D/data/steward-ledger.migrating"
echo "[4] migrate while the run is in flight"; migrate
echo "[5] finish the run, migrate again"
"$NODE" -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('$L');db.prepare(\"UPDATE steward_runs SET state='finished' WHERE id='run1'\").run();db.close()"
migrate
echo "[6] verify after the upgrade"
run sleep 1
echo "[7] v8 rows and migration-done"
"$NODE" -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('$L');console.log(JSON.stringify({runs:db.prepare('SELECT id,state,cwd FROM steward_runs').all(),done:db.prepare(\"SELECT COUNT(*) n FROM steward_project_events WHERE dedupeKey LIKE 'migration-done:%'\").get(),lease:db.prepare(\"SELECT COUNT(*) n FROM sqlite_master WHERE name='steward_lease'\").get()}));db.close()"
