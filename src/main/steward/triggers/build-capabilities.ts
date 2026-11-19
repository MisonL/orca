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
 *
 * **Not in place: ⑥ 升级连续性.** The mechanism (`updater/update-interrupt.ts`) is on the branch, but
 * the two end-to-end acceptance runs §6.3 续跑协议 5 names — daemon form surviving an upgrade, window
 * form resumed by `--launch` + `--resume` and labelled — have not been executed on a real upgrade.
 * The gate exists to keep external work off a shell whose guarantees nobody has watched hold, so the
 * honest answer is that it is missing until those runs pass. Consequence today: a due schedule fires,
 * is recorded, and refuses to dispatch with a card saying which guarantee is absent. That is the
 * intended degraded state, not a bug — and it is what makes the acceptance run the thing that turns
 * the trigger engine on.
 */
import { ADMISSION_PREREQUISITES, type AdmissionPrerequisite } from './trigger-model'
import type { AvailablePrerequisites } from './trigger-model'

/** The prerequisites this build has verified it can honour. */
const IN_PLACE: ReadonlySet<AdmissionPrerequisite> = new Set(
  ADMISSION_PREREQUISITES.filter((prerequisite) => prerequisite !== 'update-continuity')
)

/**
 * The set the gate is handed. `known: true` because this file is the record — the absence of ⑥ above
 * is a decision written down, not an unknown.
 */
export function thisBuildPrerequisites(): AvailablePrerequisites {
  return { known: true, available: IN_PLACE }
}
