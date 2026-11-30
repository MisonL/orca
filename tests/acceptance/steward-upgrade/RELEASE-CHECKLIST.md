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

- [x] Re-smoked 2026-11-30 on a dist build containing `8294dc3456` (batch 46): the schedule was
      accepted, the `external-task` rule dispatched, and the run was live in the daemon PTY with
      cwd under the folder project (`<folderPath>.steward/worktrees/<taskId>` — the folder itself
      is a git checkout, so the workspace is a per-task worktree). A folder with no local
      absolute path (a remote host's folder, or an id no profile row names) is expected to be
      **refused** with an error card — that half was not exercised on hardware; the unit cases
      pin it. The daemon places folders too since batch 47 (`orcad-steward.ts` builds the same
      lookup from its profile store); the orcad form itself is still unexercised on hardware.
      Gotcha found on the way: the stub `claude` must be on the app's login-shell PATH or
      drafting silently degrades to `escalate-ambiguous` (see `README.md`).
