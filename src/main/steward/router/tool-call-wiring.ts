import type { AgentToolCallObservation } from '../../agent-hooks/agent-tool-call-observer'
import { getPtyIdForPaneKey } from '../../ipc/pty/pane/key-state'
import { getLedger } from '../ledger/ledger-singleton'
import { recordToolCallBypass } from './hook-evidence'

/**
 * The production half of the verify bypass check (design §2.3): an agent-hooks observation of a
 * tool call that **ran** becomes a ledger write, on the same pane → pty → run chain the view uses.
 *
 * Only the after half is judged, on purpose. A call the permission layer denies fires `PreToolUse`
 * and no Post event at all (measured 2026-12-14 on the macOS test machine with a probe hook on all
 * three Bash events), so judging before would record commands the run never executed — and the
 * acceptance criterion is about executed commands. The after half covers both success and
 * `PostToolUseFailure`, i.e. every call that really reached the shell.
 *
 * Runs inside the agent hook's HTTP handling, so it must never throw: an exception here would turn a
 * tool call the agent made into a failed hook. A ledger that has not booted is not an error either —
 * nothing was recorded for this run, so there is no evidence to lose.
 *
 * Only Claude's call is judged; another agent's Bash throughput was never part of this run's chain.
 */
export function notifyToolCallExecuted(observation: AgentToolCallObservation): void {
  if (observation.source !== 'claude' || observation.phase !== 'after') {
    return
  }
  try {
    const store = getLedger()
    if (store === null) {
      return
    }
    const command = commandOf(observation.input)
    recordToolCallBypass({
      store,
      paneKey: observation.paneKey,
      resolvePtyId: getPtyIdForPaneKey,
      // A call without a string command is not a shell line `recordToolCallBypass` can judge; it
      // reads `tool_input.command` and nothing else, so leaving it out says exactly that.
      payload: {
        tool_name: observation.tool,
        ...(command === undefined ? {} : { tool_input: { command } })
      }
    })
  } catch (error) {
    console.error('[steward] could not record an executed tool call:', error)
  }
}

/** The command string of a `Bash` call's input, or undefined when the input carries none. */
function commandOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return undefined
  }
  const command = (input as { command?: unknown }).command
  return typeof command === 'string' ? command : undefined
}
