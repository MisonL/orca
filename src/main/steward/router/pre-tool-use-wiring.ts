import type { AgentToolCallObservation } from '../../agent-hooks/agent-tool-call-observer'
import { getPtyIdForPaneKey } from '../../ipc/pty/pane/key-state'
import { getLedger } from '../ledger/ledger-singleton'
import { recordPreToolUse } from './hook-evidence'

/**
 * The production half of the verify bypass check (design §2.3): an agent-hooks observation becomes a
 * ledger write, on the same pane → pty → run chain the view uses.
 *
 * Runs inside the agent hook's HTTP handling, so it must never throw: an exception here would turn a
 * tool call the agent made into a failed hook. A ledger that has not booted is not an error either —
 * nothing was recorded for this run, so there is no evidence to lose.
 *
 * Only Claude's `before` half is judged. Another agent's call is not the run's `Bash` throughput this
 * route is about, and the after half already carries the outcome the evidence chain reads.
 */
export function notifyPreToolUse(observation: AgentToolCallObservation): void {
  if (observation.source !== 'claude' || observation.phase !== 'before') {
    return
  }
  try {
    const store = getLedger()
    if (store === null) {
      return
    }
    const command = commandOf(observation.input)
    recordPreToolUse({
      store,
      paneKey: observation.paneKey,
      resolvePtyId: getPtyIdForPaneKey,
      // A call without a string command is not a shell line `recordPreToolUse` can judge; it reads
      // `tool_input.command` and nothing else, so leaving it out says exactly that.
      payload: {
        tool_name: observation.tool,
        ...(command === undefined ? {} : { tool_input: { command } })
      }
    })
  } catch (error) {
    console.error('[steward] could not record a pre-tool-use event:', error)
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
