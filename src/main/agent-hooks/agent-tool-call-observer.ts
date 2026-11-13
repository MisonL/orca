import type { AgentHookSource } from '../../shared/agent-hook-listener/transport/agent-hook-relay'
import { readAgentToolCall, type AgentToolCallOwner } from './agent-tool-call-reader'

/**
 * A fan-out for the tool calls the agent-hooks server already accepted, for consumers that need the
 * *whole* payload rather than a status line's preview.
 *
 * The status pipeline truncates `tool_input` for display, so a consumer that judges what a call is
 * about to run — the steward's verify bypass check is the first — cannot read it there: a long command
 * would look unparseable and be recorded as a bypass that never happened. This is the one place on the
 * hook path that holds the raw body and the owner status ingestion accepted (which is what carries the
 * pane key), so it is where such a consumer subscribes.
 *
 * Hot path by construction: every tool call of every agent passes here. The body is parsed only when
 * someone is listening, and a subscriber that throws is logged, never allowed to fail the hook.
 */

export type AgentToolCallObservation = {
  source: AgentHookSource
  /** The pane the call came from: the owner status ingestion accepted. */
  paneKey: string
  phase: 'before' | 'after'
  tool: string
  input: unknown
}

type Observer = (observation: AgentToolCallObservation) => void

const observers = new Set<Observer>()

/** Subscribe to accepted tool calls; returns the unsubscribe. */
export function addAgentToolCallObserver(fn: Observer): () => void {
  observers.add(fn)
  return () => {
    observers.delete(fn)
  }
}

/**
 * Hand one accepted hook post to the subscribers. Does nothing at all — not even a parse — while
 * nobody is subscribed, and a post the reader cannot name a call from is handed to nobody.
 */
export function notifyAgentToolCallObservers(
  source: AgentHookSource,
  body: unknown,
  owner: AgentToolCallOwner
): void {
  if (observers.size === 0) {
    return
  }
  const call = readAgentToolCall(source, body, owner)
  if (call === null) {
    return
  }
  const observation: AgentToolCallObservation = {
    source,
    paneKey: owner.paneKey,
    phase: call.phase,
    tool: call.payload.tool,
    input: call.payload.input
  }
  // Snapshot first: a subscriber may unsubscribe (or subscribe) while being notified, and neither may
  // change who hears about the call already in flight. A live Set iterator would pick up an insert
  // made mid-notification and hand the same call to the new subscriber.
  for (const observer of Array.from(observers)) {
    try {
      observer(observation)
    } catch (error) {
      console.error('[agent-hooks] a tool call observer failed:', error)
    }
  }
}
