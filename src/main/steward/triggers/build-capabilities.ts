/**
 * What this build can honestly put behind an external event (C-M4-21). A literal set, not a probe:
 * every entry is a claim about code that exists, and a probe that "checked" would restate the same
 * claim with more ways to be wrong. The day one of these stops being true, the entry is what gets
 * removed — and the gate then records `skipped: prerequisite-missing` instead of dispatching.
 *
 * In place:
 * ① 停滞终止：`watchdog/stall-watchdog.ts` + `progress-watchdog.ts`, wired in `router-runtime.ts`.
 * ② 跨版本 verify：`ledger/ledger-transition.ts` + `ledger/command-evidence.ts`.
 * ③ 租约 fencing：`lease/` + the fence in every write (`serialized-writer.ts`).
 * ④ 只读/控制面 DTO：`runtime/rpc/steward-read-rpc.ts` + `remote/remote-projection.ts`.
 * ⑤ per-task worktree：`worktree/`.
 * ⑥ 升级连续性：`updater/update-interrupt.ts` + `update-interrupt-hook.ts`.
 *
 * ⑥'s two §6.3 续跑协议 5 acceptance runs passed on the test machine on 2026-11-29: the daemon form
 * kept its worker (same pid, same process) across a real same-path bundle swap, with the ledger run
 * still open afterwards; the window form resumed the run with exactly one `--resume` and the pre-quit
 * hook labelled it through the real updater chain (a real pending update from the app's own feed →
 * renderer `quitAndInstall` → `pre_quit_cleanup` → one `interrupted` project event carrying version
 * and `resume:true`). What the runs did not cover — the signed ShipIt swap itself, the orcad shell,
 * and Windows/Linux — does not change those guarantees and lives on the release checklist instead of
 * inside this gate.
 */
import { ADMISSION_PREREQUISITES, type AdmissionPrerequisite } from './trigger-model'
import type { AvailablePrerequisites } from './trigger-model'

/** The prerequisites this build has verified it can honour. */
const IN_PLACE: ReadonlySet<AdmissionPrerequisite> = new Set(ADMISSION_PREREQUISITES)

/**
 * The set the gate is handed. `known: true` because this file is the record — every entry, and the
 * day one is removed again, that removal is a decision written down, not an unknown.
 */
export function thisBuildPrerequisites(): AvailablePrerequisites {
  return { known: true, available: IN_PLACE }
}
