// @vitest-environment happy-dom

/**
 * A control action belongs to the source it was asked of (§6.4): a slow refusal that resolves
 * after the pane switched instances must not paint under the new instance's banner — while the
 * same refusal for the live source still must.
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StewardRemotePane } from './StewardRemotePane'

type ControlOutcome =
  | { ok: true }
  | { ok: false; code?: string; delivered: boolean; reason?: string }

const summary = {
  ledgerMaxUpdatedAt: 4,
  projects: 1,
  openRuns: 0,
  pendingDecisions: 0,
  pendingCards: 0,
  unpricedEndedRuns: 0,
  budgetBasis: null,
  globalPausedUntil: null
}

function stubWindow(remoteControl: unknown): void {
  const remoteRead = vi.fn(async ({ method }: { method: string }) => ({
    reachable: true as const,
    result: method === 'steward.read.summary' ? summary : { ledgerMaxUpdatedAt: 4, rows: [] }
  }))
  Object.assign(globalThis.window, { api: { steward: { remoteRead, remoteControl } } })
}

afterEach(() => {
  cleanup()
})

describe('StewardRemotePane stale control completion', () => {
  it('drops a message that landed for the previous source when the page remounts the pane', async () => {
    const remoteControl = vi.fn(async () => ({ ok: false as const, delivered: true }))
    stubWindow(remoteControl)
    const { container, rerender } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pause]')).not.toBeNull()
    )
    const pause = container.querySelector('[data-steward-remote-pause]')
    if (pause === null) {
      throw new Error('pause control missing')
    }
    fireEvent.click(pause)
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('refused')
    )
    // The page keys this pane by source, so switching remounts it and the message never outlives
    // its instance. Mutation: render without the key (state adjusted across sources instead) →
    // env-1's refusal keeps showing under env-2's name, about an action env-2 never saw.
    rerender(<StewardRemotePane key="env-2" environmentId="env-2" environmentName="Other box" />)
    await waitFor(() => expect(container.querySelector('[role="alert"]')).toBeNull())
  })

  it('drops a refusal that resolves after the pane switched sources', async () => {
    let resolveControl: (outcome: ControlOutcome) => void = () => undefined
    const remoteControl = vi.fn(
      () =>
        new Promise<ControlOutcome>((resolve) => {
          resolveControl = resolve
        })
    )
    stubWindow(remoteControl)
    const { container, rerender } = render(
      <StewardRemotePane environmentId="env-1" environmentName="Build box" />
    )
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pause]')).not.toBeNull()
    )
    const pause = container.querySelector('[data-steward-remote-pause]')
    if (pause === null) {
      throw new Error('pause control missing')
    }
    fireEvent.click(pause)
    await waitFor(() => expect(remoteControl).toHaveBeenCalledTimes(1))
    rerender(<StewardRemotePane environmentId="env-2" environmentName="Other box" />)
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pause]')).not.toBeNull()
    )
    // The old host's refusal lands only now.
    await act(async () => {
      resolveControl({ ok: false, delivered: true })
    })
    // Mutation: drop the live-source guard in the control callback → the old host's refusal paints
    // under the new host's banner, and the person retries an action the other instance refused.
    expect(container.querySelector('[role="alert"]')).toBeNull()
    // The identical refusal for the source that is live now must still paint — the absence above
    // is the guard, not dead wiring.
    const pause2 = container.querySelector('[data-steward-remote-pause]')
    if (pause2 === null) {
      throw new Error('pause control missing after switch')
    }
    fireEvent.click(pause2)
    await waitFor(() => expect(remoteControl).toHaveBeenCalledTimes(2))
    await act(async () => {
      resolveControl({ ok: false, delivered: true })
    })
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('refused')
    )
  })
})
