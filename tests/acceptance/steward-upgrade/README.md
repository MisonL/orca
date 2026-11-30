# Steward M4 upgrade acceptance harness

Manual, host-side acceptance runs for the steward M4 "升级不中断 / 续跑并标注" contract
(design `docs/superpowers/specs/2026-11-15-steward-m4-events-and-self-healing-design.md` §6.3).
These scripts drive **packaged bundles** on a dedicated macOS test VM through CDP; they are not
Playwright tests and nothing here runs in CI.

Everything below was last executed end to end on 2026-11-29 (see
`.superpowers/sdd/2026-11-15-steward-m4/progress.md` batches 39–44).

## Host layout

Scripts read `$ACCEPT_ROOT` (default `$HOME/accept`):

```
$ACCEPT_ROOT/
  node/v24/bin/node            # a plain Node for CDP drives and ledger reads
  projects/acceptance/         # git checkout used as the workspace; bin/claude is the stub
  live/Orca.app                # the bundle under test (ad-hoc signed)
  smoke/Orca.app               # copy with the gate byte-patched (see helpers/asar-open-gate.mjs)
  claude.log                   # the stub writes every invocation here
  cdp/ run/ *.mjs              # copied from this directory (see below)
```

Copy the helpers out of this folder onto the host before running:

```sh
cp helpers/*.mjs helpers/*.js "$ACCEPT_ROOT/"
cp cdp/*.mjs "$ACCEPT_ROOT/cdp/"
mkdir -p "$ACCEPT_ROOT/run"
cp run/*.sh "$ACCEPT_ROOT/run/"
```

`helpers/setup-workspace*.js` contain the fixture's absolute path (`/Users/qdm/accept/projects`);
edit the two path constants for a different host. Inside the shell scripts, `$H` is
`${ACCEPT_ROOT:-$HOME/accept}`.

## Bundle preparation

- Build with `pnpm run build:unpack`, copy `dist/mac*/Orca.app` into `$ACCEPT_ROOT/live/Orca.app`,
  and `codesign --force --deep --sign -` it. The acceptance machine never sees a signed build;
  that path is on `RELEASE-CHECKLIST.md`.
- **Before every launch of a newly built binary**: delete the stale keychain item
  (`security delete-generic-password -s "orca Safe Storage"`) and keep the login keychain
  unlocked. An ad-hoc re-signed binary invalidates the item's ACL, and the app's main thread
  hangs in `SecItemCopyMatching` — quit timeouts and CDP `Runtime.evaluate` timeouts follow.
- The stub `projects/acceptance/bin/claude` must answer `--version` immediately, or the agent
  probe blocks the main thread. It answers the router's `-p` judgement too (see its header).
- **The stub's directory must be on the app's login-shell PATH** (e.g. one line in
  `~/.zprofile`). The router drafts with `runProcess` under a login shell; a missing `claude`
  makes the draft silently return null, and the decision degrades to `escalate-ambiguous`
  ("the dispatch has no complete plan") with **no `claude.log` written** — indistinguishable
  from a product bug unless you check for that file. This was the folder smoke's real blocker
  on 2026-11-30, not the folder resolver.
- Stop apps only by the main-process pid or the `MacOS/Orca ` suffix. `pkill -f
  "<Bundle>/Contents/"` also matches `<Bundle>/Contents/Frameworks/Orca Helper.app/…/daemon-entry.js`
  and kills the daemon whose survival is the thing under test.
- The ledger's `pty_id` for a daemon-owned run is the daemon session id (`acceptance-<run>` in
  seeded runs; `<worktreeId>@@<sessionId>` for a dispatched folder/git workspace), never the
  `claude` child pid.

## Scripts

| Script                                   | What it proves                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run/swap-accept.sh`                     | daemon form: same path, bundle swapped while the app runs → daemon pid unchanged, worker same pid, ledger run still open, app view lists it.                                                                                                                                         |
| `run/serve-accept.sh`                    | `Orca --serve` form survives SIGTERM restart with the daemon and run intact.                                                                                                                                                                                                         |
| `run/resume-accept.sh`                   | window form: after a restart the boot recovery resumes the run with exactly one `--resume`, replaying workspace + env, and records `recovered`.                                                                                                                                      |
| `run/label-accept4.sh`                   | label half: a real pending update from the app's feed → renderer `quitAndInstall()` → `pre_quit_cleanup` → one `interrupted` project event (`interrupted-by-upgrade`, version, `resume:true`). The app stays open because no zip was downloaded, so the test bundle is not replaced. |
| `run/smoke-git.sh`                       | trigger engine with the admission gate open: a due `FREQ=HOURLY;BYMINUTE=…` schedule becomes an accepted trigger, the router drafts a plan through `claude -p`, dispatches into a per-task git worktree, and the worker runs in the daemon PTY.                                      |
| `run/smoke-folder.sh`                    | the same chain for a folder (non-git) workspace: `folder:<id>` carries no path, so the host's lookup places the run in `<folderPath>/.orca/steward/runs/<taskId>`; point `SMOKE_APP` at a bundle whose `out/main` contains the `project-directory.ts` fix.                           |
| `run/verify-e2e.sh`                      | cross-version `orca steward verify`: evidence written on a v8 file, `evidence: missing` inside the migration window, exit code always the sub-command's.                                                                                                                             |
| `run/clientless.sh`, `run/view-check.sh` | zero-client survival and the app's own steward view answering.                                                                                                                                                                                                                       |

`run/label-accept4.sh` as shipped reads status through a `.tmp` file that is only moved into
place after it parses as JSON. The original run of this batch read a stale status file for six
minutes because a killed CDP drive left the previous answer behind — keep the `.tmp` pattern.

## Gate byte patch (smoke only)

`helpers/asar-open-gate.mjs` flips the 17 bytes of the only ``e=>e!==`update-continuity` ``
comparison in `out/main/index.js` inside a copy of the bundle, so the smoke exercises dispatch
without a full rebuild:

```sh
cp -R "$ACCEPT_ROOT/live/Orca.app" "$ACCEPT_ROOT/smoke/Orca.app"
node helpers/asar-open-gate.mjs "$ACCEPT_ROOT/smoke/Orca.app/Contents/Resources/app.asar"
codesign --force --deep --sign - "$ACCEPT_ROOT/smoke/Orca.app"
```

The replacement literal has the same length, so the asar header and every
offset stay valid; re-sign the copy afterwards. It is a test-machine artifact patch, never a
product change. A rebuild through `build:unpack` is the supported path when time allows — on the
2026-11-29 run the host's HDD made that impractical, and a directory-layout extraction
(`Resources/app`) does **not** boot: several consumers hardcode `Resources/app.asar.unpacked`
(forked children, plugin host, pty spawn), which a plain directory cannot satisfy.

## Gap found by the smoke (fixed in code, not yet re-smoked)

A **folder** workspace's `worktreeId` is `folder:<id>` (no `::`), and the router used to split
worktree ids on `::` for the project's cwd. For a folder project that produced no directory:
`draftPlan` returned null and the decision escalated as `router-error` ("the dispatch has no
complete plan to run"), while the dispatcher's fallback would have created a directory named
after the id. Git workspaces were unaffected.

Both shapes now go through `src/main/steward/router/project-directory.ts`; the desktop passes a
lookup built from the profile's folder workspaces (`bootStewardLedgerAndRouter`'s last argument),
and a folder with no absolute, local path is **refused** (an error card, no run) instead of being
placed under an invented path. Both hosts build that lookup from their own profile store (the
window in `main-process-ready.ts`, the daemon in `orcad-steward.ts`, both through `folderLookupOf`),
so a folder project is placed by whichever host holds the lease; a folder on another host, or an
id no profile row names, is still refused.

Re-smoking the folder flavour (`run/smoke-folder.sh`) needs a build that contains this change —
the byte-patched copy of a shipped bundle does not. Expected after the fix: trigger `accepted`,
decision `dispatch`, a run whose cwd is `<folderPath>/.orca/steward/runs/<taskId>`, and a daemon
PTY.

## Rebuilding just `out/main` into an existing bundle

A release bundle packs `out/main/index.js` (and its chunks) inside `app.asar`, so copying a
rebuilt `out/main` into `app.asar.unpacked` alone changes nothing: Electron resolves the entry
through the archive header, whose chunk entries carry the old hash names. Two helpers make the
swap work without a full `build:unpack`:

```sh
# 1. Build only the main target (minutes, not a full package build).
ORCA_ELECTRON_VITE_TARGET=main node config/scripts/run-electron-vite-build.mjs \
  --config config/electron-vite-target.config.cts --ignoreConfigWarning

# 2. Point the archive's out/main at the files on disk. The header is rewritten in place inside
#    its existing slot; packed bytes, other entries and every offset stay untouched.
node helpers/asar-remap-main.mjs "$ACCEPT_ROOT/live/Orca.app/Contents/Resources/app.asar" out/main

# 3. Copy the rebuilt entry + chunks over the bundle's unpacked tree, then re-sign.
tar -czf main.tgz -C out/main index.js chunks
# (on the host) tar -xzf main.tgz -C "$ACCEPT_ROOT/live/Orca.app/Contents/Resources/app.asar.unpacked/out/main"
codesign --force --deep --sign - "$ACCEPT_ROOT/live/Orca.app"
```

`helpers/asar-remap-main.mjs` writes integrity blocks from the files on disk (Electron faults on
an unpacked entry whose hash does not match) and lists only the chunks the rebuilt entry actually
requires, because the header slot is a fixed length. `helpers/asar-open-gate.mjs` now accepts
either the archive or an unpacked `out/main/index.js` and both gate shapes.
