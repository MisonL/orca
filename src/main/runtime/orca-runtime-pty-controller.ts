import { OrcaRuntimeWithGetRuntimeId } from './workspaces/session-hosts/get-runtime-id'
import { stopPtyWithoutPane, type RuntimePtyStopVerdict } from './pty-stop-without-pane'
import type { RuntimePtyController } from './runtime-pty-controller-contract'
import type {
  AutomaticWorkResumeOutcome,
  AutomaticWorkStatus
} from '../../shared/host-spawn-admission'
import type {
  TerminalLimitStatus,
  TerminalLimitUpdate
} from '../../shared/terminal/runtime-policy/terminal-limit-policy'

export abstract class OrcaRuntimeWithPtyController extends OrcaRuntimeWithGetRuntimeId {
  setPtyController(controller: RuntimePtyController | null): void {
    // Why: CLI terminal writes must go through the main-owned PTY registry
    // instead of tunneling back through renderer IPC, or live handles could
    // drift from the process they are supposed to control during reloads.
    this.ptyController = controller
  }

  /** Null when the local terminal owner has no fork gate (in-process fallback, older daemon). */
  async terminalLimit(update?: TerminalLimitUpdate): Promise<TerminalLimitStatus | null> {
    return (await this.ptyController?.terminalLimit?.(update)) ?? null
  }

  async getAutomaticWorkStatus(): Promise<AutomaticWorkStatus | null> {
    return (await this.ptyController?.getAutomaticWorkStatus?.()) ?? null
  }

  async resumeAutomaticWork(): Promise<AutomaticWorkResumeOutcome> {
    return (await this.ptyController?.resumeAutomaticWork?.()) ?? null
  }

  /**
   * Stop the PTY named whether or not a pane still holds it, for the steward's stop channel (M5 §4.9):
   * a run records a pty id, and a terminal whose pane closed mid-run would otherwise be unstoppable.
   * `null` is the host declining to answer, which the caller must keep as a refusal.
   */
  async stopPtyById(ptyId: string, deadlineMs: number): Promise<RuntimePtyStopVerdict | null> {
    return stopPtyWithoutPane(this.ptyController, ptyId, deadlineMs)
  }
}
