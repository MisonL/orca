/**
 * The remote pane's pure rules: a value off the socket is either the shape this build wrote or it is
 * dropped; a full read is merged into what is on screen without making rows vanish; only an open
 * decision accepts an answer.
 */
import { describe, expect, it } from 'vitest'
import {
  isRemoteDecision,
  isRemoteOutcome,
  isRemoteProject,
  mergeRemoteRows,
  narrowRemoteRows,
  narrowRemoteSummary,
  remoteCardActions,
  remoteDecisionActions
} from './steward-remote-model'
import type { StewardRemoteOutcome } from '../../../../shared/steward-remote-types'

const summary = {
  ledgerMaxUpdatedAt: 7,
  projects: 2,
  openRuns: 1,
  pendingDecisions: 3,
  pendingCards: 4,
  unpricedEndedRuns: 2,
  budgetBasis: 'run-count',
  globalPausedUntil: null
}

describe('narrowRemoteSummary', () => {
  it('keeps a well-formed summary, including the §9 basis', () => {
    expect(narrowRemoteSummary(summary)).toEqual(summary)
  })

  it('drops a summary missing a count instead of filling in zero', () => {
    const { pendingCards: _dropped, ...rest } = summary
    // Mutation: default missing counts to 0 → the pane claims "no cards" for a broken answer.
    expect(narrowRemoteSummary(rest)).toBeNull()
  })

  it('treats an unknown basis as none, so the pane claims no basis rather than echoing garbage', () => {
    // Mutation: pass `budgetBasis` through unchecked → the pane would render an unknown value.
    expect(narrowRemoteSummary({ ...summary, budgetBasis: 'dollars-ish' })?.budgetBasis).toBeNull()
  })

  it('reads a missing unpriced tally as "not reported", never as zero', () => {
    const { unpricedEndedRuns: _dropped, ...olderHost } = summary
    // Mutation: default the missing tally to 0 → the pane claims a host counted and found none.
    expect(narrowRemoteSummary(olderHost)?.unpricedEndedRuns).toBeNull()
    expect(narrowRemoteSummary({ ...summary, unpricedEndedRuns: -1 })?.unpricedEndedRuns).toBeNull()
    expect(narrowRemoteSummary({ ...summary, unpricedEndedRuns: 3 })?.unpricedEndedRuns).toBe(3)
  })

  it('reads the §8.2 global pause as a raw figure, and anything else as no pause', () => {
    // Mutation: coerce the pause to a boolean here → the pane can no longer say until when, and a
    // clock comparison moves from the view (which knows its own time) into this pure rule.
    expect(narrowRemoteSummary({ ...summary, globalPausedUntil: 9_000 })?.globalPausedUntil).toBe(
      9_000
    )
    const { globalPausedUntil: _omitted, ...olderHost } = summary
    expect(narrowRemoteSummary(olderHost)?.globalPausedUntil).toBeNull()
    expect(
      narrowRemoteSummary({ ...summary, globalPausedUntil: 'tomorrow' })?.globalPausedUntil
    ).toBeNull()
  })
})

describe('narrowRemoteRows', () => {
  const decision = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    decisionRef: 'ref-a',
    projectRef: 'ref-b',
    targetId: 'event:1',
    stage: 'pending',
    at: 1,
    ...overrides
  })

  it('keeps a window whose rows all pass their guard', () => {
    const rows = narrowRemoteRows(
      { rows: [decision(), decision({ decisionRef: 'ref-c' })] },
      isRemoteDecision
    )
    expect(rows).toHaveLength(2)
  })

  it('rejects the whole window when any row fails its guard', () => {
    const rows = narrowRemoteRows({ rows: [decision(), { nope: 1 }] }, isRemoteDecision)
    // Mutation: filter the bad row out → the merge keeps the previous copy of the unreadable row,
    // so a corrupt window renders as a fresh one with its stale rows still actionable.
    expect(rows).toBeNull()
  })

  it('returns null when the answer has no rows array at all', () => {
    // Mutation: return `[]` for a non-read answer → a refusal looks like an empty steward.
    expect(narrowRemoteRows({ error: 'forbidden' }, isRemoteOutcome)).toBeNull()
  })
})

describe('isRemoteProject', () => {
  const project = {
    projectRef: `ref-${'c'.repeat(30)}`,
    displayName: 'atlas',
    kind: 'git',
    permissionLevel: 'standard',
    autoPaused: false,
    createdAt: 2
  }

  it('keeps a well-formed row, with or without the optional display name', () => {
    expect(isRemoteProject(project)).toBe(true)
    const { displayName: _omitted, ...olderHost } = project
    // A host that predates the name still lists its projects; the pane falls back to the ref.
    expect(isRemoteProject(olderHost)).toBe(true)
  })

  it('drops a row whose pause flag the pane cannot read', () => {
    // Mutation: pass any value through → the pause control's direction is guessed from a value the
    // host never wrote, offering pause on a paused project or resume on a running one.
    expect(isRemoteProject({ ...project, autoPaused: 'no' })).toBe(false)
    expect(isRemoteProject({ ...project, autoPaused: undefined })).toBe(false)
  })

  it('keeps an empty display name as "no name", but drops a non-string one', () => {
    // Mutation: drop the row on '' → a host that serializes an absent name as '' hides a project
    // that the component could still render by its ref.
    expect(isRemoteProject({ ...project, displayName: '' })).toBe(true)
    expect(isRemoteProject({ ...project, displayName: 7 })).toBe(false)
  })

  it('fails a name that carries a path separator (§6.4: no path-shaped strings)', () => {
    // Mutation: accept any string → a misconfigured or hostile host renders '/Users/secret' in
    // the pane, exactly the leak the DTO's name field exists to avoid.
    expect(isRemoteProject({ ...project, displayName: '/Users/secret/atlas' })).toBe(false)
    expect(isRemoteProject({ ...project, displayName: 'C:\\Work\\atlas' })).toBe(false)
    expect(isRemoteProject({ ...project, displayName: 'atlas-2' })).toBe(true)
  })

  it('validates the fields a later reader of the full DTO would trust', () => {
    // Mutation: skip these checks → the predicate types rows whose union fields are garbage, and
    // the first consumer of `kind`/`permissionLevel` reads undefined through a StewardRemoteProject.
    expect(isRemoteProject({ ...project, kind: 'folder' })).toBe(true)
    expect(isRemoteProject({ ...project, kind: 'workspace' })).toBe(false)
    expect(isRemoteProject({ ...project, kind: undefined })).toBe(false)
    expect(isRemoteProject({ ...project, permissionLevel: 'full' })).toBe(true)
    expect(isRemoteProject({ ...project, permissionLevel: 'god' })).toBe(false)
  })

  it('drops a row that cannot be acted on', () => {
    expect(isRemoteProject({ ...project, projectRef: '' })).toBe(false)
    expect(isRemoteProject({ ...project, createdAt: 'yesterday' })).toBe(false)
  })
})

describe('mergeRemoteRows', () => {
  it('replaces a row it already had and keeps ones the read did not return', () => {
    const previous = [
      { ref: 'a', label: 'old' },
      { ref: 'b', label: 'kept' }
    ]
    const incoming = [{ ref: 'a', label: 'new' }]
    // Mutation: assign instead of merge → 'b' disappears on a truncated read.
    expect(mergeRemoteRows(previous, incoming, (row) => row.ref)).toEqual([
      { ref: 'a', label: 'new' },
      { ref: 'b', label: 'kept' }
    ])
  })
})

describe('remoteDecisionActions', () => {
  it('offers both answers while the card is open and none once it is applied', () => {
    expect(remoteDecisionActions('pending')).toEqual(['approve-dispatch-once', 'reject-dispatch'])
    // Mutation: offer answers on applied decisions → the button can only be refused.
    expect(remoteDecisionActions('applied')).toEqual([])
  })
})

describe('remoteCardActions', () => {
  const card = (overrides: Partial<StewardRemoteOutcome>): StewardRemoteOutcome => ({
    ref: 'card-7',
    projectRef: 'ref-p',
    kind: 'card',
    state: 'pending',
    label: '待答卡片',
    at: 3,
    cardKind: 'evidence-passed',
    targetId: 'event:7',
    hasRun: true,
    ...overrides
  })

  it('builds the answers the desktop would offer on the same card', () => {
    const actions = remoteCardActions(card({}))
    // Mutation: hard-code the two decision answers here → an evidence card gets approve/reject,
    // which the router refuses by kind.
    expect(actions.map((action) => action.action)).toEqual(['accept-output', 'redo-output'])
    expect(actions.every((action) => action.targetId === 'event:7')).toBe(true)
    // The feedback field belongs to the redo and nothing else, exactly as on the desktop.
    expect(actions.find((action) => action.action === 'redo-output')?.takesFeedback).toBe(true)
  })

  it('drops an answer that needs a run when the card names none', () => {
    const actions = remoteCardActions(card({ cardKind: 'router-error', hasRun: false }))
    // Mutation: pass `hasRun: true` regardless → "retry once" is offered on a card the router
    // refuses, so the person presses a button that cannot work.
    expect(actions.map((action) => action.action)).not.toContain('retry-once')
    expect(actions.map((action) => action.action)).toEqual(['acknowledge', 'reject-dispatch'])
  })

  it('offers nothing on a card that is already handled', () => {
    // Mutation: ignore the state → a stale row keeps a live button that can only be refused.
    expect(remoteCardActions(card({ state: 'handled' }))).toEqual([])
  })

  it('offers nothing when the host did not send the whole handle', () => {
    const { targetId: _gone, ...withoutHandle } = card({})
    // Mutation: build `event:${ref}` from the row's own ref → the answer names an id that may not
    // be the card's, and the failure looks like a refusal rather than a stale host.
    expect(remoteCardActions(withoutHandle as StewardRemoteOutcome)).toEqual([])
    const { hasRun: _none, ...withoutRun } = card({})
    expect(remoteCardActions(withoutRun as StewardRemoteOutcome)).toEqual([])
    const { cardKind: _kind, ...withoutKind } = card({})
    expect(remoteCardActions(withoutKind as StewardRemoteOutcome)).toEqual([])
  })

  it('offers nothing for a kind this build does not know, instead of throwing in a render', () => {
    // The kind came off a socket. `cardActions` has no default branch, so an unknown kind would throw
    // while rendering and take the whole pane with it.
    const future = card({ cardKind: 'future-kind' as StewardRemoteOutcome['cardKind'] })
    expect(remoteCardActions(future)).toEqual([])
    // A known kind with no card at all (`note`) is the same answer for a different reason.
    expect(remoteCardActions(card({ cardKind: 'note' }))).toEqual([])
  })

  it('offers nothing for a card whose only answer is the desktop marker', () => {
    // `launch-failed` is answered by `steward:setDecisionHandled`, which has no RPC counterpart.
    expect(remoteCardActions(card({ cardKind: 'launch-failed' }))).toEqual([])
  })

  it('ignores a target that is not a card handle', () => {
    // Mutation: accept any string → `Number('x')` becomes NaN and the answer names no card.
    expect(remoteCardActions(card({ targetId: 'run-9' }))).toEqual([])
    expect(remoteCardActions(card({ targetId: 'event:7x' }))).toEqual([])
  })
})
