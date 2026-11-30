# Steward M4 release checklist

The acceptance harness in this folder proves §6.3's guarantees on ad-hoc signed bundles over a
real daemon and a real pending update, but four things cannot be exercised on that machine. Run
these once on a signing-capable release host before the first shipped update.

## 1. Signed ShipIt swap (macOS)

- [ ] Install the previous signed release from the real feed; start a steward run and leave it open.
- [ ] Update to the new signed release through the app's own updater (`check` → `download` →
      `quitAndInstall`). Confirm ShipIt replaces the bundle and relaunches.
- [ ] Confirm: the run's worker survives in the daemon (same process, same PTY), the ledger keeps
      the run open through the replacement, and boot recovery neither restarts nor duplicates it.
- [ ] Confirm the window form: when the PTY dies with the app, the run is labelled
      `interrupted-by-upgrade` exactly once and resumes with one `--resume` after relaunch.

Why not on the test VM: no Developer ID signing identity; an ad-hoc rebuild has no stable keychain
ACL, and a real ShipIt swap replaces the very bundle the harness patches.

## 2. orcad / supervised serve shell

- [ ] On a host running `orca serve --supervise`, update via `serve-update-handoff`: the supervisor
      restarts orcad, the daemon keeps its PTYs, and the ledger continues from the last recorded
      decision.
- [ ] Confirm no `update-interrupt` note is written for daemon-owned runs (the hook's
      `daemonOwnsFreshPersistentPtys` predicate) and that a real window-form quit still is.

## 3. Windows and Linux

- [ ] Windows NSIS update and Linux AppImage/deb/rpm paths: the pre-quit cleanup runs, the
      window-form hook marks open runs, and resume uses the same `--resume` contract.
- [ ] Confirm the package-manager paths that refuse native install (deb/rpm marker, unusable
      marker) still surface their coded messages instead of a silent quit.

## 4. Feed availability during update

- [ ] The pinned check used in `label-accept4.sh` hits the real GitHub release URL. Confirm the
      shipped feed is reachable from the update machine, that `latest-mac.yml` matches the tag,
      and that a rate-limited or unreachable feed leaves the app running with an `error` status
      (never a half-quit).

## 5. Folder (non-git) projects

- [ ] Re-smoke folder projects from a build that contains the `project-directory.ts` fix
      (batch 45): schedules and external events for a folder project must dispatch into
      `<folderPath>/.orca/steward/runs/<taskId>` instead of escalating as `router-error`. A
      folder with no local absolute path (a remote host's folder, or orcad, which passes no
      lookup) is expected to be **refused** with an error card. Run `run/smoke-folder.sh`
      (`SMOKE_APP` selects the bundle). See `README.md` "Gap found by the smoke".
