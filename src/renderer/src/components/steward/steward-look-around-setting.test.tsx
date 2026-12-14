// @vitest-environment happy-dom

/**
 * 四处看看's settings block (M5 §4.4/§4.6): the switch that turns the daily look on, and the paused
 * projects with their one way back. The rules pinned here are the ones a person would notice: the
 * switch writes only `enabled` (a block that does not enable itself never runs), a pause is shown
 * with the project it belongs to, and 「重新开启」 goes through the RPC and then re-reads the truth.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { StewardLookAroundSettings } from '../../../../shared/steward-settings-types'
import type { StewardLookStatusResult } from '../../../../shared/steward-look-view-types'
import { StewardLookAroundSetting } from './steward-look-around-setting'

type LookStatus = () => Promise<StewardLookStatusResult>
type ClearPause = (args: {
  projectId: string
}) => Promise<{ ok: true } | { error: { code: string } }>

const lookStatus = vi.fn<LookStatus>()
const clearLookAroundPause = vi.fn<ClearPause>()

let onChange: Mock<(next: StewardLookAroundSettings) => void | Promise<void>>

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('the element this test needs is missing')
  }
  return value
}

function Harness({
  initial
}: {
  initial: StewardLookAroundSettings | undefined
}): React.JSX.Element {
  const [lookAround, setLookAround] = useState(initial)
  return (
    <StewardLookAroundSetting
      lookAround={lookAround}
      onChange={(next) => {
        onChange(next)
        setLookAround(next)
      }}
      refreshKey={1}
      projectName={(id) => (id === 'p1' ? 'atlas' : id)}
    />
  )
}

beforeEach(() => {
  lookStatus.mockReset()
  clearLookAroundPause.mockReset()
  onChange = vi.fn()
  lookStatus.mockResolvedValue({
    statuses: [
      { projectId: 'p1', lastLookAt: null, failureStreak: 0, pausedAt: null, pausedReason: null }
    ]
  })
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    steward: { lookStatus, clearLookAroundPause }
  }
})

afterEach(() => {
  cleanup()
})

describe('StewardLookAroundSetting', () => {
  it('writes enabled:true from the switch, and nothing else', async () => {
    render(<Harness initial={undefined} />)
    await waitFor(() => expect(lookStatus).toHaveBeenCalledTimes(1))

    fireEvent.click(must(screen.getByRole('checkbox')))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ enabled: true }))
  })

  it('shows a paused project and re-opens it through the RPC, then re-reads the status', async () => {
    lookStatus.mockResolvedValueOnce({
      statuses: [
        {
          projectId: 'p1',
          lastLookAt: 5_000,
          failureStreak: 10,
          pausedAt: 9_000,
          pausedReason: 'consecutive-failures'
        }
      ]
    })
    clearLookAroundPause.mockResolvedValue({ ok: true })
    render(<Harness initial={{ enabled: true }} />)

    expect(await screen.findByText('atlas')).toBeTruthy()
    expect(screen.getByText('Paused after 10 consecutive failed looks')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))

    await waitFor(() => expect(clearLookAroundPause).toHaveBeenCalledWith({ projectId: 'p1' }))
    // The second read answers the cleared state: the paused line must disappear.
    await waitFor(() =>
      expect(screen.queryByText('Paused after 10 consecutive failed looks')).toBeNull()
    )
    expect(lookStatus.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('renders no pause lines when nothing is paused', async () => {
    render(<Harness initial={{ enabled: true }} />)
    await waitFor(() => expect(lookStatus).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
  })

  it('writes awakeCapMinutes when the cap changes, keeping the switch as it was', async () => {
    render(<Harness initial={{ enabled: true }} />)
    await waitFor(() => expect(lookStatus).toHaveBeenCalledTimes(1))

    // The default cap is shown as the current choice; picking a longer leash is one write.
    const cap = must(screen.getByLabelText('Stop a look after'))
    if (!(cap instanceof HTMLSelectElement)) {
      throw new Error('the awake cap must be a select')
    }
    expect(cap.value).toBe('10')
    fireEvent.change(cap, { target: { value: '30' } })

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ enabled: true, awakeCapMinutes: 30 })
    )
  })

  it('writes cadence when the schedule changes', async () => {
    render(<Harness initial={{ enabled: true }} />)
    await waitFor(() => expect(lookStatus).toHaveBeenCalledTimes(1))

    const schedule = must(screen.getByLabelText('Look schedule'))
    if (!(schedule instanceof HTMLSelectElement)) {
      throw new Error('the look schedule must be a select')
    }
    expect(schedule.value).toBe('daily')
    fireEvent.change(schedule, { target: { value: 'hourly6' } })

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ enabled: true, cadence: 'hourly6' })
    )
  })

  it('shows a stored cap the choices do not name, rather than pretending it is the default', async () => {
    render(<Harness initial={{ enabled: true, awakeCapMinutes: 20 }} />)
    await waitFor(() => expect(lookStatus).toHaveBeenCalledTimes(1))

    const cap = must(screen.getByLabelText('Stop a look after'))
    if (!(cap instanceof HTMLSelectElement)) {
      throw new Error('the awake cap must be a select')
    }
    expect(cap.value).toBe('20')
    expect(screen.getByRole('option', { name: '20 minutes' })).toBeTruthy()
  })

  it('hides the awake cap until the look is switched on', async () => {
    render(<Harness initial={undefined} />)
    await waitFor(() => expect(lookStatus).toHaveBeenCalledTimes(1))

    expect(screen.queryByLabelText('Stop a look after')).toBeNull()
  })
})
