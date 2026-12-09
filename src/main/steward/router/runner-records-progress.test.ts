import { describe, expect, it } from 'vitest'
import type { RouterDeps } from './runner-context'
import { writeCard } from './runner-records'
import * as s from './runner.test-support'

/**
 * A card's dedupe key, for the kind the progress watchdog writes (M4 §8.1, C-M4-20).
 *
 * The watchdog writes its alert directly (`progress-watchdog.ts`, key `progress-stalled:<runId>`),
 * so the router only meets the kind when a rule escalates one. A kind the key builder does not know
 * is the worst failure mode available here: `dedupeKeyOf` returns `undefined`, the card is written
 * with no key, and every repeat is a new card.
 */

const { makeStore, tick } = s

function writeCardFor(
  store: ReturnType<typeof makeStore>,
  decisionId: number,
  input: { kind: 'progress-stalled'; runId: string | null; taskId: string | null }
): { id: number; dedupeKey?: string | null } {
  const id = writeCard(
    {
      deps: { store } as unknown as RouterDeps,
      decisionId,
      trigger: { ...tick(1), projectId: 'p1' },
      snapshot: null,
      draft: null
    },
    { kind: input.kind, taskId: input.taskId, runId: input.runId, detail: 'commands keep failing' }
  )
  if (id === null) {
    throw new Error('the fixture claim is not a look; it must write a card')
  }
  const card = store.listProjectEvents('p1').find((event) => event.id === id)
  return card === undefined ? { id } : { id, dedupeKey: card.dedupeKey }
}

describe('the progress watchdog card key', () => {
  it('keys one alert per run, the same way the watchdog writes it', () => {
    const store = makeStore()
    const first = writeCardFor(store, 1, { kind: 'progress-stalled', runId: 'r1', taskId: 't1' })
    // Mutation: leave the kind out of `dedupeKeyOf` → the card is written with a null key and a
    // second write for the same run mints a second card.
    expect(first.dedupeKey).toBe('progress-stalled:r1')
    const again = writeCardFor(store, 2, {
      kind: 'progress-stalled',
      runId: 'r1',
      taskId: 't1'
    })
    expect(again.id).toBe(first.id)
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'progress-stalled')).toHaveLength(
      1
    )
  })

  it('falls back to the decision when the alert names no run', () => {
    const store = makeStore()
    const { dedupeKey } = writeCardFor(store, 7, {
      kind: 'progress-stalled',
      runId: null,
      taskId: null
    })
    // The same fallback the two run-scoped kinds use, so two alerts with no run never collapse.
    expect(dedupeKey).toBe('progress-stalled:7')
  })
})
