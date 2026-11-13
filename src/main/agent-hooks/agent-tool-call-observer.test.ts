import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addAgentToolCallObserver,
  notifyAgentToolCallObservers,
  type AgentToolCallObservation
} from './agent-tool-call-observer'

const owner = {
  paneKey: 'tab-1:4e2a1f60-0000-4000-8000-000000000001',
  worktreeId: 'wt-1',
  hookEventName: 'PreToolUse'
}

/** The hook post as the listener hands it on: `payload` is the JSON string the script sent. */
const body = (hook: Record<string, unknown>): unknown => ({ payload: JSON.stringify(hook) })

/**
 * A body that throws the moment anything reads it. The observer runs on every tool call of every
 * agent, so "nothing subscribed" has to mean the body is never touched — not merely that the parse
 * happened to succeed.
 */
const unreadableBody = new Proxy(
  {},
  {
    get(): never {
      throw new Error('the body was read')
    },
    ownKeys(): never {
      throw new Error('the body was read')
    }
  }
)

const unsubscribes: (() => void)[] = []

function observe(fn: (observation: AgentToolCallObservation) => void): void {
  unsubscribes.push(addAgentToolCallObserver(fn))
}

afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) {
    unsubscribe()
  }
  vi.restoreAllMocks()
})

describe('agent tool call observers', () => {
  it('never touches the body while nothing subscribes', () => {
    expect(() => notifyAgentToolCallObservers('claude', unreadableBody, owner)).not.toThrow()
    // A malformed body is not a reason to throw on the hook path either.
    expect(() => notifyAgentToolCallObservers('claude', '{not json', owner)).not.toThrow()
  })

  it('reads the body once and hands every subscriber the phase, tool and input', () => {
    const first: AgentToolCallObservation[] = []
    const second: AgentToolCallObservation[] = []
    observe((observation) => first.push(observation))
    observe((observation) => second.push(observation))

    notifyAgentToolCallObservers(
      'claude',
      body({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }),
      owner
    )

    const expected: AgentToolCallObservation[] = [
      {
        source: 'claude',
        paneKey: owner.paneKey,
        phase: 'before',
        tool: 'Bash',
        input: { command: 'ls' }
      }
    ]
    expect(first).toEqual(expected)
    expect(second).toEqual(expected)
  })

  it('says nothing for a post the reader cannot name a call from', () => {
    const seen: AgentToolCallObservation[] = []
    observe((observation) => seen.push(observation))
    notifyAgentToolCallObservers('claude', body({ tool_name: 'Bash' }), {
      ...owner,
      hookEventName: 'Notification'
    })
    expect(seen).toEqual([])
  })

  it('keeps notifying the others when one subscriber throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen: string[] = []
    observe(() => {
      throw new Error('a subscriber that cannot cope')
    })
    observe((observation) => seen.push(observation.tool))

    notifyAgentToolCallObservers('claude', body({ tool_name: 'Read' }), owner)

    expect(seen).toEqual(['Read'])
    expect(error).toHaveBeenCalledWith(
      '[agent-hooks] a tool call observer failed:',
      expect.any(Error)
    )
  })

  it('keeps the others when an earlier subscriber threw, in subscription order', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const order: string[] = []
    observe(() => {
      order.push('first')
      throw new Error('a subscriber that cannot cope')
    })
    observe(() => order.push('second'))

    notifyAgentToolCallObservers('claude', body({ tool_name: 'Read' }), owner)

    expect(order).toEqual(['first', 'second'])
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('stops delivering to a subscriber that unsubscribed, and unsubscribing twice is safe', () => {
    const seen: string[] = []
    const unsubscribe = addAgentToolCallObserver((observation) => seen.push(observation.tool))
    notifyAgentToolCallObservers('claude', body({ tool_name: 'Read' }), owner)
    unsubscribe()
    unsubscribe()
    notifyAgentToolCallObservers('claude', body({ tool_name: 'Read' }), owner)
    expect(seen).toEqual(['Read'])
  })

  it('notifies the subscribers a call had when it started, not ones added while they ran', () => {
    const seen: string[] = []
    observe(() => {
      // A subscriber that subscribes while being notified must not see the same call twice.
      unsubscribes.push(addAgentToolCallObserver((observation) => seen.push(observation.tool)))
    })

    notifyAgentToolCallObservers('claude', body({ tool_name: 'Bash' }), owner)

    expect(seen).toEqual([])
  })
})
