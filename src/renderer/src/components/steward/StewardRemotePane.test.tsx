// @vitest-environment happy-dom

/**
 * The remote pane (§6.4): it reads the environment it names — on the host's change feed when there
 * is one, on the clock when there is not — words each refusal differently, and answers a card
 * through that environment only. Non-delivery is shown, never written locally.
 */
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_POLL_MS, StewardRemotePane } from './StewardRemotePane'
import { useRemoteSteward } from './use-remote-steward'

type Answer =
  | { reachable: true; result: Record<string, unknown> }
  | { reachable: false; reason: string }

type StreamCallbacks = {
  onResponse: (response: {
    ok: boolean
    result?: unknown
    error?: { code: string; message: string }
  }) => void
  onError?: (error: unknown) => void
  onClose?: () => void
}

const summary = {
  ledgerMaxUpdatedAt: 4,
  projects: 2,
  openRuns: 1,
  pendingDecisions: 1,
  pendingCards: 1,
  unpricedEndedRuns: 0,
  budgetBasis: null,
  globalPausedUntil: null
}

function harness(answerFor: (method: string) => Answer) {
  const remoteRead = vi.fn(async ({ method }: { method: string }) => answerFor(method))
  const remoteAnswer = vi.fn(async () => ({ ok: true as const }))
  type ControlOutcome =
    | { ok: true }
    | { ok: false; code?: string; delivered: boolean; reason?: string }
  const remoteControl = vi.fn(
    async (_args: {
      environmentId: string
      arg: { action: string; until?: number; projectRef?: string }
    }): Promise<ControlOutcome> => ({
      ok: true
    })
  )
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    steward: { remoteRead, remoteAnswer, remoteControl }
  }
  return { remoteRead, remoteAnswer, remoteControl }
}

/**
 * The runtime transport a paired desktop has: the pane subscribes through it. Without this,
 * `window.api.runtimeEnvironments` is absent and the pane falls back to polling — which is the
 * fallback's only test seam in this suite, so it stays deliberate.
 */
function withChangeFeed() {
  const calls: StreamCallbacks[] = []
  const unsubscribe = vi.fn()
  const subscribe = vi.fn(async (_args: unknown, callbacks: StreamCallbacks) => {
    calls.push(callbacks)
    return { unsubscribe, sendBinary: () => undefined }
  })
  ;(
    globalThis as unknown as { window: { api: { runtimeEnvironments: unknown } } }
  ).window.api.runtimeEnvironments = { subscribe }
  return { calls, unsubscribe, subscribe }
}

const rows = {
  'steward.read.summary': summary,
  'steward.read.projects': {
    ledgerMaxUpdatedAt: 4,
    rows: [
      {
        projectRef: 'ref-cccccccccccccccccccccccccccccc',
        displayName: 'atlas',
        kind: 'git',
        permissionLevel: 'standard',
        autoPaused: false,
        createdAt: 2
      }
    ]
  },
  'steward.read.decisions': {
    ledgerMaxUpdatedAt: 4,
    rows: [
      {
        decisionRef: 'ref-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        projectRef: 'ref-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        targetId: 'event:12',
        stage: 'pending',
        rule: 'dispatch',
        verdictKind: 'escalate',
        reason: 'needs a person',
        originRef: null,
        at: 3
      }
    ]
  },
  'steward.read.outcomes': {
    ledgerMaxUpdatedAt: 4,
    rows: [
      {
        ref: 'task-1',
        projectRef: 'ref-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        kind: 'task',
        state: 'accepted',
        label: '已验收',
        at: 3
      }
    ]
  }
}

/** The outcomes answer with one extra card row, merged over `rows`. */
function withCards(...cards: Record<string, unknown>[]): typeof rows {
  const outcomes = rows['steward.read.outcomes']
  return {
    ...rows,
    'steward.read.outcomes': {
      ...outcomes,
      rows: [...outcomes.rows, ...cards] as unknown as typeof outcomes.rows
    }
  }
}

const evidenceCard = {
  ref: 'card-7',
  projectRef: 'ref-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  kind: 'card',
  state: 'pending',
  label: '待答卡片',
  at: 4,
  cardKind: 'evidence-passed',
  targetId: 'event:7',
  hasRun: true
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the remote steward pane', () => {
  it('words a refusal by its reason instead of showing an empty steward', async () => {
    harness((method) =>
      method === 'steward.read.summary'
        ? { reachable: false, reason: 'forbidden' }
        : { reachable: false, reason: 'forbidden' }
    )
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    // Mutation: render every failure as 'unreachable' → a stale pairing reads as a dead host.
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('pair')
    )
  })

  it('reads the environment it was given, and never another', async () => {
    const { remoteRead, remoteControl } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-9" environmentName="Build box" />
    )
    // The projects read reaches the per-project controls: the row the host sent is rendered, and a
    // click is answered through this very environment — the whole control path, end to end.
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-project]')).not.toBeNull()
    )
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-steward-remote-project] button')?.click()
    })
    expect(remoteControl).toHaveBeenCalledWith({
      environmentId: 'env-9',
      arg: expect.objectContaining({
        action: 'pause-project',
        projectRef: 'ref-cccccccccccccccccccccccccccccc'
      })
    })
    // Mutation: drop the environment from the call → the desktop's own steward is queried instead.
    for (const call of remoteRead.mock.calls) {
      expect((call[0] as { environmentId?: string }).environmentId).toBe('env-9')
    }
  })

  it('answers through the environment and reloads after a successful answer', async () => {
    const { remoteRead, remoteAnswer } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).not.toBeNull()
    )
    const before = remoteRead.mock.calls.length
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-steward-remote-decision] button')?.click()
    })
    expect(remoteAnswer).toHaveBeenCalledWith({
      environmentId: 'env-1',
      action: 'approve-dispatch-once',
      targetId: 'event:12'
    })
    await waitFor(() => expect(remoteRead.mock.calls.length).toBeGreaterThan(before))
  })

  it('shows a non-delivery as a retryable sentence and writes nothing anywhere', async () => {
    harness((method) => ({ reachable: true, result: rows[method as keyof typeof rows] }))
    const remoteAnswer = vi.fn(async () => ({
      ok: false as const,
      code: 'steward_unreachable',
      delivered: false
    }))
    ;(
      globalThis as unknown as { window: { api: { steward: Record<string, unknown> } } }
    ).window.api.steward['remoteAnswer'] = remoteAnswer
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).not.toBeNull()
    )
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-steward-remote-decision] button')?.click()
    })
    // Mutation: restore `recordUndelivered` → it calls getLedger, which this test never provides.
    await waitFor(() =>
      expect(container.querySelectorAll('[role="alert"]').length).toBeGreaterThan(0)
    )
  })

  it('polls when the host has no change feed, so an open pane still follows it', async () => {
    vi.useFakeTimers()
    const { remoteRead } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    render(<StewardRemotePane environmentId="env-1" environmentName="Build box" />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const first = remoteRead.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS)
    })
    // Mutation: drop the fallback interval → the pane freezes on whatever it read when it mounted.
    expect(remoteRead.mock.calls.length).toBeGreaterThan(first)
  })

  it('reads on the feed instead of the clock, and the clock resumes only when it stops', async () => {
    vi.useFakeTimers()
    const { remoteRead } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const feed = withChangeFeed()
    render(<StewardRemotePane environmentId="env-1" environmentName="Build box" />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(feed.calls).toHaveLength(1)
    const initial = remoteRead.mock.calls.length
    // Silent for longer than the fallback period: a live feed must not be polled alongside.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS * 4)
    })
    // Mutation: keep the 5 s interval running beside the feed → this count grows.
    expect(remoteRead.mock.calls.length).toBe(initial)
    await act(async () => {
      feed.calls[0]?.onResponse({ ok: true, result: { scope: 'run', projectRef: null } })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // Mutation: ignore frames → the change frame reads nothing and the count stays put.
    expect(remoteRead.mock.calls.length).toBeGreaterThan(initial)
    const afterFrame = remoteRead.mock.calls.length
    await act(async () => {
      feed.calls[0]?.onClose?.()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS)
    })
    // Mutation: fall back without a poll timer → a closed feed leaves the pane frozen.
    expect(remoteRead.mock.calls.length).toBeGreaterThan(afterFrame)
  })

  it('ends the feed when the pane goes away', async () => {
    const { remoteRead } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const feed = withChangeFeed()
    const { unmount } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() => expect(remoteRead).toHaveBeenCalled())
    await waitFor(() => expect(feed.calls).toHaveLength(1))
    unmount()
    // Mutation: keep the subscription → a dead pane leaves a listener on the host's stream.
    expect(feed.unsubscribe).toHaveBeenCalled()
  })

  it('ignores frames that arrive after the pane is gone', async () => {
    vi.useFakeTimers()
    const { remoteRead } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const feed = withChangeFeed()
    const { unmount } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(feed.calls).toHaveLength(1)
    unmount()
    // Unsubscribing is an async IPC round trip: a frame can still land between the unmount and the
    // unsubscribe taking effect. It must not start a poll timer nobody will ever clear, nor read on
    // a dead pane's behalf.
    await act(async () => {
      feed.calls[0]?.onError?.({ code: 'late', message: 'arrived after unmount' })
    })
    const after = remoteRead.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS * 3)
    })
    // Mutation: let the callbacks run after cleanup → the fallback timer keeps reading forever.
    expect(remoteRead.mock.calls.length).toBe(after)
  })

  it('never reads the old environment after a source switch', async () => {
    // A pending read resolves in two halves: the result (guarded by `generation`) and the `finally`
    // that releases coalescing and follows a queued `again` (not guarded). A change arriving for the
    // new environment while the old read is in flight must not make the old read's `finally` start
    // another read with the old closure — that read would overwrite the new environment's rows.
    type Answer = { environmentId: string; method: string }
    const answers: Answer[] = []
    const gates: { resolve: (answer: unknown) => void }[] = []
    const remoteRead = vi.fn(({ environmentId, method }: Answer): Promise<unknown> => {
      answers.push({ environmentId, method })
      return new Promise((resolve) => {
        gates.push({ resolve })
      })
    })
    ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
      steward: { remoteRead, remoteAnswer: vi.fn() }
    }
    const { rerender, result } = renderHook(({ id }) => useRemoteSteward(id), {
      initialProps: { id: 'env-A' }
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(answers).toHaveLength(4)
    rerender({ id: 'env-B' })
    await act(async () => {
      await Promise.resolve()
    })
    // B's four reads are in flight; a change frame for B arrives while A's reads are still pending.
    act(() => result.current.reload())
    expect(answers).toHaveLength(8)
    await act(async () => {
      for (const gate of gates.slice(0, 4)) {
        gate.resolve(rows[gate === gates[0] ? 'steward.read.summary' : 'steward.read.decisions'])
      }
    })
    await act(async () => {
      await Promise.resolve()
    })
    // No extra read may have started: the queued `again` belonged to that old load and must die
    // with it. Removing both the source check in `reload` and the epoch check in the `finally`
    // would start a ninth read with environmentId env-A here, and its rows could overwrite B's.
    expect(answers).toHaveLength(8)
    expect(answers.slice(8).every((answer) => answer.environmentId === 'env-B')).toBe(true)
  })

  it("starts a new environment from nothing instead of the old one's rows", async () => {
    const remoteRead = vi.fn(
      async ({ environmentId, method }: { environmentId: string; method: string }) => {
        if (environmentId === 'env-A') {
          return { reachable: true, result: rows[method as keyof typeof rows] }
        }
        return {
          reachable: true,
          result:
            method === 'steward.read.summary'
              ? summary
              : { ledgerMaxUpdatedAt: summary.ledgerMaxUpdatedAt, rows: [] }
        }
      }
    )
    ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
      steward: { remoteRead, remoteAnswer: vi.fn() }
    }
    const { container, rerender } = render(
      <StewardRemotePane environmentId="env-A" environmentName="A" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).not.toBeNull()
    )
    rerender(<StewardRemotePane environmentId="env-B" environmentName="B" />)
    // The merge keeps rows a read did not return, on purpose — so a switch that does not start
    // from nothing shows the old host's cards under the new host's name, with buttons that answer
    // through the new environment. Mutation: drop the reset → A's decision card never leaves.
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).toBeNull()
    )
  })

  it('ignores an answer that lands after the source switched, instead of reading the old host', async () => {
    // The answer's success callback holds the *click-time* `reload` and `markAnswered`, whose
    // environment is the one the click was made in. Landing after a switch, the read's generation
    // bump is the newest one — nothing in the switch refuses it — so it re-reads the old host and
    // merges its rows into the new host's panel, and the answer would close a *new* host's card
    // that shares the old card's event id (ids are per-host, and collide by nature).
    const reads: { environmentId: string; method: string }[] = []
    let releaseAnswer: () => void = () => undefined
    const answerGate = new Promise<void>((resolve) => {
      releaseAnswer = () => resolve()
    })
    // B's own card, pending, with the SAME answer handle the answer for A names (`event:12`): a
    // markAnswered that ignores the source would close this card without anyone answering it.
    const bCard = {
      ref: 'card-12',
      projectRef: 'ref-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      kind: 'card',
      state: 'pending',
      label: '待答卡片',
      at: 4,
      cardKind: 'router-error',
      targetId: 'event:12',
      hasRun: false
    }
    const remoteRead = vi.fn(
      async ({ environmentId, method }: { environmentId: string; method: string }) => {
        reads.push({ environmentId, method })
        if (environmentId === 'env-A') {
          return { reachable: true, result: rows[method as keyof typeof rows] }
        }
        return {
          reachable: true,
          result:
            method === 'steward.read.summary'
              ? summary
              : method === 'steward.read.outcomes'
                ? { ledgerMaxUpdatedAt: 4, rows: [bCard] }
                : { ledgerMaxUpdatedAt: summary.ledgerMaxUpdatedAt, rows: [] }
        }
      }
    )
    const remoteAnswer = vi.fn(async () => {
      await answerGate
      return { ok: true as const }
    })
    ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
      steward: { remoteRead, remoteAnswer }
    }
    const { container, rerender } = render(
      <StewardRemotePane environmentId="env-A" environmentName="A" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).not.toBeNull()
    )
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        '[data-steward-remote-decision] button'
      ) as HTMLButtonElement
    )
    await waitFor(() => expect(remoteAnswer).toHaveBeenCalled())
    rerender(<StewardRemotePane environmentId="env-B" environmentName="B" />)
    await waitFor(() =>
      expect(
        container.querySelector('[data-steward-remote-outcome="card-12"] button')
      ).not.toBeNull()
    )
    const before = reads.length
    await act(async () => {
      releaseAnswer()
      await answerGate
    })
    // Mutation: drop the hook's source check in `reload` → a full read of env-A follows the late
    // answer, and its rows merge into B.
    expect(reads.slice(before).every((read) => read.environmentId === 'env-B')).toBe(true)
    // Mutation: drop the hook's source check in `markAnswered` → B's card-12 flips to handled
    // because the old host's answer named the same `event:` id.
    expect(
      container.querySelector('[data-steward-remote-outcome="card-12"]')?.getAttribute('data-state')
    ).toBe('pending')
    expect(container.querySelector('[data-steward-remote-decision]')).toBeNull()
  })

  it('does not show a refused answer from the old host under the new host', async () => {
    // The refusal sentence is the pane's own state, and a callback outlives a source switch: an
    // answer that the old host refused must not be printed as if the new host refused it. (The
    // read path is the hook's own gate; this guard covers only the panel-local message.)
    let releaseAnswer: (value: { ok: boolean; delivered: boolean }) => void = () => undefined
    const answerGate = new Promise<{ ok: boolean; delivered: boolean }>((resolve) => {
      releaseAnswer = resolve
    })
    const remoteRead = vi.fn(
      async ({ environmentId, method }: { environmentId: string; method: string }) => {
        if (environmentId === 'env-A') {
          return { reachable: true, result: rows[method as keyof typeof rows] }
        }
        return {
          reachable: true,
          result:
            method === 'steward.read.summary'
              ? summary
              : { ledgerMaxUpdatedAt: summary.ledgerMaxUpdatedAt, rows: [] }
        }
      }
    )
    const remoteAnswer = vi.fn(async () => await answerGate)
    ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
      steward: { remoteRead, remoteAnswer }
    }
    const { container, rerender } = render(
      <StewardRemotePane environmentId="env-A" environmentName="A" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).not.toBeNull()
    )
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        '[data-steward-remote-decision] button'
      ) as HTMLButtonElement
    )
    await waitFor(() => expect(remoteAnswer).toHaveBeenCalled())
    rerender(<StewardRemotePane environmentId="env-B" environmentName="B" />)
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).toBeNull()
    )
    await act(async () => {
      releaseAnswer({ ok: false, delivered: true })
      await answerGate
    })
    // Mutation: drop the pane's source check around `setAnswerError` → "That instance refused the
    // answer." appears under B, about an answer B never received.
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('closes an answered card at once, even when the next read no longer returns it', async () => {
    // Over the window's quota the projection keeps unanswered cards first, so a just-answered card
    // can be absent from every later read. The merge keeps rows a read did not return — so without
    // the answer's own record, the pane would show a still-waiting card whose answer is already
    // recorded, and clicking it again is refused with "already been answered".
    let outcomesReads = 0
    const remoteRead = vi.fn(async ({ method }: { environmentId: string; method: string }) => {
      if (method === 'steward.read.outcomes') {
        outcomesReads += 1
        return {
          reachable: true,
          result:
            outcomesReads === 1
              ? withCards(evidenceCard)['steward.read.outcomes']
              : { ledgerMaxUpdatedAt: 4, rows: [] }
        }
      }
      return {
        reachable: true,
        result: method === 'steward.read.summary' ? summary : { ledgerMaxUpdatedAt: 4, rows: [] }
      }
    })
    const remoteAnswer = vi.fn(async () => ({ ok: true as const }))
    ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
      steward: { remoteRead, remoteAnswer }
    }
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(
        container.querySelector('[data-steward-remote-outcome="card-7"] button')
      ).not.toBeNull()
    )
    // The host's wire label is placeholder Chinese ('待答卡片'); this window is English, so the
    // wording must be derived from state, never copied off the wire.
    const cardRow = (): Element | null =>
      container.querySelector('[data-steward-remote-outcome="card-7"]')
    expect(cardRow()?.textContent).toContain('Waiting for your answer')
    expect(cardRow()?.textContent).not.toContain('待答卡片')
    expect(
      container.querySelector('[data-steward-remote-outcome="task-1"]')?.textContent
    ).toContain('Accepted')
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-steward-remote-outcome="card-7"] button')
        ?.click()
      await Promise.resolve()
    })
    await waitFor(() => expect(outcomesReads).toBeGreaterThan(1))
    // Mutation: wait for the next read to report the answer → this row stays "pending" forever when
    // the answered card no longer fits the window.
    expect(
      container.querySelector('[data-steward-remote-outcome="card-7"]')?.getAttribute('data-state')
    ).toBe('handled')
    expect(container.querySelector('[data-steward-remote-outcome="card-7"] button')).toBeNull()
    // markAnswered records the state; the wording follows the state locally (wire says '已答卡片').
    expect(cardRow()?.textContent).toContain('Answered card')
    expect(cardRow()?.textContent).not.toContain('已答卡片')
  })

  it('says when the other instance is globally paused, and says nothing when the pause has run out', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-24T10:00:00Z') })
    const paused = (until: number | null): void => {
      cleanup()
      harness((method) => ({
        reachable: true,
        result:
          method === 'steward.read.summary'
            ? { ...summary, globalPausedUntil: until }
            : rows[method as keyof typeof rows]
      }))
    }
    const future = Date.now() + 60 * 60 * 1000
    paused(future)
    const on = render(<StewardRemotePane environmentId="env-1" environmentName="Build box" />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // Mutation: drop the banner, or compare the pause against the host's clock instead of this
    // one → a paused steward looks like a running one and the person hunts for a stall instead.
    expect(on.container.querySelector('[data-steward-remote-paused]')).not.toBeNull()
    // A pause whose deadline has passed is not a pause: the ledger keeps the old figure.
    paused(Date.now() - 1000)
    const off = render(<StewardRemotePane environmentId="env-1" environmentName="Build box" />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(off.container.querySelector('[data-steward-remote-paused]')).toBeNull()
  })

  it('says how many ended sessions settled at their estimate', async () => {
    harness((method) => ({
      reachable: true,
      result:
        method === 'steward.read.summary'
          ? { ...summary, unpricedEndedRuns: 2 }
          : rows[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    // Mutation: drop the line, or read the count from `pendingCards` → the sentence is missing or
    // quotes the wrong number; a lockscreen reader would take the estimate for settled fact.
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-unpriced]')?.textContent).toContain('2')
    )
  })

  it('stays silent when the host counted nothing unpriced, or did not report a count', async () => {
    const quiet = (unpricedEndedRuns: number | undefined): void => {
      cleanup()
      harness((method) => ({
        reachable: true,
        result:
          method === 'steward.read.summary'
            ? { ...summary, unpricedEndedRuns }
            : rows[method as keyof typeof rows]
      }))
    }
    quiet(0)
    const zero = render(<StewardRemotePane environmentId="env-1" environmentName="Build box" />)
    await waitFor(() =>
      expect(zero.container.querySelector('[data-steward-remote-summary]')).not.toBeNull()
    )
    // Mutation: render the sentence at zero → the pane says a settled thing about nothing.
    expect(zero.container.querySelector('[data-steward-remote-unpriced]')).toBeNull()
    // A host that predates the tally omits the field; quoting 0 would be inventing a count.
    quiet(undefined)
    const absent = render(<StewardRemotePane environmentId="env-1" environmentName="Build box" />)
    await waitFor(() =>
      expect(absent.container.querySelector('[data-steward-remote-summary]')).not.toBeNull()
    )
    expect(absent.container.querySelector('[data-steward-remote-unpriced]')).toBeNull()
  })

  it('answers any card kind, with the buttons the desktop would show on it', async () => {
    const answers = withCards(evidenceCard)
    const { remoteAnswer } = harness((method) => ({
      reachable: true,
      result: answers[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-outcome="card-7"]')).not.toBeNull()
    )
    // Mutation: keep the pane's own two-button list → an evidence card gets approve/reject, which
    // the router refuses by kind, and the person cannot accept the output from here.
    const accept = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-steward-remote-outcome="card-7"] button'
      )
    ].find((button) => button.textContent === 'Accept the output')
    expect(accept).toBeDefined()
    await act(async () => {
      accept?.click()
    })
    expect(remoteAnswer).toHaveBeenCalledWith({
      environmentId: 'env-1',
      action: 'accept-output',
      targetId: 'event:7'
    })
  })

  it('carries the feedback a redo needs', async () => {
    const answers = withCards(evidenceCard)
    const { remoteAnswer } = harness((method) => ({
      reachable: true,
      result: answers[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-feedback]')).not.toBeNull()
    )
    fireEvent.change(container.querySelector('[data-steward-remote-feedback]') as HTMLElement, {
      target: { value: 'the log is misleading' }
    })
    const redo = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-steward-remote-outcome="card-7"] button'
      )
    ].find((button) => button.textContent === 'Redo with feedback')
    await act(async () => {
      redo?.click()
    })
    // Mutation: drop the feedback from the call → the redo is submitted with no reason, and the
    // worker that gets it is told to redo without being told what was wrong.
    expect(remoteAnswer).toHaveBeenCalledWith({
      environmentId: 'env-1',
      action: 'redo-output',
      targetId: 'event:7',
      feedback: 'the log is misleading'
    })
  })

  it('leaves the decision card to the decision list instead of showing its buttons twice', async () => {
    const answers = withCards({
      ...evidenceCard,
      ref: 'card-12',
      targetId: 'event:12',
      cardKind: 'decision-pending'
    })
    harness((method) => ({
      reachable: true,
      result: answers[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-decision]')).not.toBeNull()
    )
    // Mutation: answer every card from the outcomes list → the same card has two button sets, one
    // of which answers without the rule's reason the decision row exists to show.
    expect(container.querySelector('[data-steward-remote-outcome="card-12"] button')).toBeNull()
    expect(container.querySelector('[data-steward-remote-decision] button')).not.toBeNull()
  })

  it('offers the card its own answers when no decision row carries it', async () => {
    // A hand-off card (a full-access project held for approval): the judgement itself is already
    // applied — the card is what still waits. The decisions list only shows *pending* decisions, so
    // there is no row above to answer through; a card that also refuses its own buttons here would
    // make the question unanswerable from this pane (Codex #7).
    const answers = {
      ...withCards({
        ...evidenceCard,
        ref: 'card-20',
        targetId: 'event:20',
        cardKind: 'decision-pending',
        hasRun: false
      }),
      'steward.read.decisions': {
        ledgerMaxUpdatedAt: 4,
        rows: [
          {
            decisionRef: 'ref-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            projectRef: 'ref-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            targetId: 'event:20',
            stage: 'applied',
            rule: 'escalate-ambiguous',
            verdictKind: 'escalate',
            reason: 'a full-access project is never dispatched automatically',
            originRef: null,
            at: 3
          }
        ]
      }
    }
    const { remoteAnswer } = harness((method) => ({
      reachable: true,
      result: answers[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-outcome="card-20"]')).not.toBeNull()
    )
    // Mutation: keep delegating whenever the kind is decision-pending → the card shows nowhere's
    // buttons (the row above renders only pending decisions, which excludes this card) and the
    // approval can never be given.
    const approve = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-steward-remote-outcome="card-20"] button'
      )
    ].find((button) => button.textContent === 'Approve this one dispatch')
    expect(approve).toBeDefined()
    await act(async () => {
      approve?.click()
    })
    expect(remoteAnswer).toHaveBeenCalledWith({
      environmentId: 'env-1',
      action: 'approve-dispatch-once',
      targetId: 'event:20'
    })
  })

  it('pauses the other instance until tomorrow, through its own environment', async () => {
    const { remoteControl } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pause]')).not.toBeNull()
    )
    const before = Date.now()
    await act(async () => {
      ;(container.querySelector('[data-steward-remote-pause]') as HTMLButtonElement).click()
    })
    // Mutation: send the other branch's action → asking to pause resumes the instance.
    expect(remoteControl).toHaveBeenCalledTimes(1)
    const call = remoteControl.mock.calls[0]?.[0] as {
      environmentId: string
      arg: { action: string; until: number }
    }
    expect(call.environmentId).toBe('env-1')
    expect(call.arg.action).toBe('pause-global')
    // The deadline is the next local midnight — §8.2's daily expiry, not "now plus an hour" and
    // not the moment of the click.
    const until = new Date(call.arg.until)
    expect(until.getHours()).toBe(0)
    expect(until.getMinutes()).toBe(0)
    expect(until.getSeconds()).toBe(0)
    expect(call.arg.until).toBeGreaterThan(before)
    expect(call.arg.until).toBeLessThanOrEqual(before + 24 * 60 * 60 * 1000 + 60_000)
  })

  it('offers resume when the instance reads as paused, and sends the resume action', async () => {
    const paused = { ...summary, globalPausedUntil: Date.now() + 3_600_000 }
    const { remoteControl } = harness((method) => ({
      reachable: true,
      result: method === 'steward.read.summary' ? paused : rows[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-resume]')).not.toBeNull()
    )
    // Mutation: keep offering pause while paused → the only offered action is a no-op extension.
    expect(container.querySelector('[data-steward-remote-pause]')).toBeNull()
    await act(async () => {
      ;(container.querySelector('[data-steward-remote-resume]') as HTMLButtonElement).click()
    })
    expect(remoteControl).toHaveBeenCalledWith({
      environmentId: 'env-1',
      arg: { action: 'resume-global' }
    })
  })

  it('words a refused control as a refusal', async () => {
    const { remoteControl } = harness((method) => ({
      reachable: true,
      result: rows[method as keyof typeof rows]
    }))
    const { container } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pause]')).not.toBeNull()
    )
    // The real channel's unwordable refusal shape: `delivered`, no `reason`. Mutation: word every
    // failure as "did not arrive" → the person retries an action the host already declined; ignore
    // result.ok entirely → a refusal looks like a landed pause and the instance keeps starting work.
    remoteControl.mockResolvedValueOnce({ ok: false, delivered: true })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-steward-remote-pause]')?.click()
    })
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('refused')
    )
  })
})
