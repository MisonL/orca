// @vitest-environment happy-dom

/**
 * 定时任务 (§5.4): the project's timers and the one desktop-local create.
 *
 * Two halves are pinned here. The create sends what the person typed — including the acceptance
 * text, which the row does not keep but C-M4-3 uses as its admission check — and a refusal keeps
 * the words in the fields; retyping a whole timer to learn it was refused is worse than the refusal.
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type {
  StewardCreateScheduleResult,
  StewardScheduleView
} from '../../../../shared/steward-view-types'
import { StewardSchedules } from './steward-schedules'

function makeSchedule(overrides: Partial<StewardScheduleView> = {}): StewardScheduleView {
  return {
    id: 'schedule-1',
    projectId: 'project-1',
    rrule: 'FREQ=DAILY;BYHOUR=9',
    text: '把昨天的 CI 失败整理成一份清单',
    parserVersion: 1,
    enabled: true,
    nextAt: new Date(2026, 10, 21, 9, 0, 0).getTime(),
    materializedUntil: new Date(2026, 11, 20, 9, 0, 0).getTime(),
    semanticsPinned: null,
    createdAt: 1,
    ...overrides
  }
}

const createSchedule = vi.fn<(args: unknown) => Promise<StewardCreateScheduleResult>>()

function renderSection({
  schedules = [] as StewardScheduleView[],
  failed = false
}: { schedules?: StewardScheduleView[]; failed?: boolean } = {}) {
  const onChanged = vi.fn()
  const result = render(
    <StewardSchedules
      projectId="project-1"
      schedules={schedules}
      failed={failed}
      onChanged={onChanged}
    />
  )
  return { ...result, onChanged }
}

function fields(container: HTMLElement): HTMLInputElement[] {
  const inputs = [...container.querySelectorAll('form input[type="text"]')]
  if (inputs.length !== 3 || !inputs.every((input) => input instanceof HTMLInputElement)) {
    throw new Error('expected the three timer fields')
  }
  return inputs as HTMLInputElement[]
}

function submitButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('form button[type="submit"]')
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('no create button rendered')
  }
  return button
}

async function fillAndSubmit(
  container: HTMLElement,
  values: { rrule: string; text: string; acceptance: string }
): Promise<void> {
  const [rrule, text, acceptance] = fields(container)
  if (!rrule || !text || !acceptance) {
    throw new Error('missing a timer field')
  }
  fireEvent.change(rrule, { target: { value: values.rrule } })
  fireEvent.change(text, { target: { value: values.text } })
  fireEvent.change(acceptance, { target: { value: values.acceptance } })
  fireEvent.submit(submitButton(container).closest('form') as HTMLFormElement)
  await act(async () => {})
}

let onChanged: Mock<() => void>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  createSchedule.mockReset()
  createSchedule.mockResolvedValue({ ok: true, schedule: makeSchedule() })
  window.api = { steward: { createSchedule } } as unknown as Window['api']
  onChanged = vi.fn()
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('StewardSchedules list', () => {
  it('lists the project’s timers with their timer text and next instant', () => {
    createSchedule.mockResolvedValue({ ok: true, schedule: makeSchedule() })
    const { container } = render(
      <StewardSchedules
        projectId="project-1"
        schedules={[makeSchedule(), makeSchedule({ id: 'schedule-2', nextAt: null })]}
        failed={false}
        onChanged={onChanged}
      />
    )

    expect(container.textContent).toContain('FREQ=DAILY;BYHOUR=9')
    expect(container.textContent).toContain('把昨天的 CI 失败整理成一份清单')
    // A timer with nothing ahead says so instead of rendering a blank where a time belongs.
    expect(container.textContent).toContain('no upcoming instant')
  })

  it('says the timers could not be read instead of posing as none', () => {
    const { container } = render(
      <StewardSchedules projectId="project-1" schedules={[]} failed onChanged={onChanged} />
    )

    expect(container.textContent).toContain('The timers could not be read.')
    expect(container.textContent).not.toContain('No timers for this project yet.')
  })

  it('keeps the create button disabled until all three answers are given', async () => {
    const { container } = render(
      <StewardSchedules projectId="project-1" schedules={[]} failed={false} onChanged={onChanged} />
    )
    expect(submitButton(container).disabled).toBe(true)

    await fillAndSubmit(container, {
      rrule: 'FREQ=DAILY;BYHOUR=9',
      text: '整理失败清单',
      acceptance: '列清每个失败作业'
    })
    expect(createSchedule).toHaveBeenCalledTimes(1)
  })
})

describe('StewardSchedules create', () => {
  it('sends the three values exactly as typed, clears them, and refreshes the ledger', async () => {
    const { container, onChanged: refresh } = renderSection()

    await fillAndSubmit(container, {
      rrule: '  FREQ=DAILY;BYHOUR=9 ',
      text: '整理失败清单',
      acceptance: '列清每个失败作业与原因'
    })

    // Mutation: drop `acceptance` from the request → main answers `invalid_input` (the field must
    // be a string) and the person cannot create any timer, while the form looks complete.
    expect(createSchedule).toHaveBeenCalledWith({
      projectId: 'project-1',
      rrule: '  FREQ=DAILY;BYHOUR=9 ',
      text: '整理失败清单',
      acceptance: '列清每个失败作业与原因'
    })
    await waitFor(() => {
      expect(fields(container).every((field) => field.value === '')).toBe(true)
    })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('names an unreadable timer text and keeps the person’s words in the fields', async () => {
    createSchedule.mockResolvedValue({ error: { code: 'steward_schedule_unreadable' } })
    const { container, onChanged: refresh } = renderSection()

    await fillAndSubmit(container, {
      rrule: 'FREQ=DAILY;COUNT=1',
      text: '整理失败清单',
      acceptance: '列清每个失败作业'
    })

    expect(container.textContent).toContain('cannot be read by this build')
    // Mutation: clear on refusal → the person loses a sentence they cannot retype from memory.
    expect(fields(container).map((field) => field.value)).toEqual([
      'FREQ=DAILY;COUNT=1',
      '整理失败清单',
      '列清每个失败作业'
    ])
    // Mutation: notify after a refusal → every pane re-reads for a timer that was never written.
    expect(refresh).not.toHaveBeenCalled()
  })

  it('names a missing acceptance and a rejected call without inventing a success', async () => {
    createSchedule.mockResolvedValue({ error: { code: 'steward_schedule_no_acceptance' } })
    const { container, onChanged: refresh } = renderSection()
    await fillAndSubmit(container, { rrule: '0 9 * * *', text: '整理', acceptance: '' })

    expect(createSchedule).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('both what it produces')

    await fillAndSubmit(container, { rrule: '0 9 * * *', text: '整理', acceptance: '看清单' })
    expect(container.textContent).toContain('both what it produces')
    expect(fields(container).map((field) => field.value)).toEqual(['0 9 * * *', '整理', '看清单'])

    createSchedule.mockRejectedValue(new Error('ipc down'))
    await fillAndSubmit(container, { rrule: '0 9 * * *', text: '整理', acceptance: '看清单' })
    expect(container.textContent).toContain('could not be created')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('disables every field and the button while the write is in flight', async () => {
    let settle!: (value: StewardCreateScheduleResult) => void
    createSchedule.mockImplementation(
      () => new Promise<StewardCreateScheduleResult>((resolve) => (settle = resolve))
    )
    const { container } = renderSection()

    const [rrule, text, acceptance] = fields(container)
    fireEvent.change(rrule as HTMLInputElement, { target: { value: '0 9 * * *' } })
    fireEvent.change(text as HTMLInputElement, { target: { value: '整理' } })
    fireEvent.change(acceptance as HTMLInputElement, { target: { value: '看清单' } })
    fireEvent.submit(submitButton(container).closest('form') as HTMLFormElement)
    await act(async () => {})

    // Mutation: keep the fields editable while waiting → a second submit is one more timer.
    expect(submitButton(container).disabled).toBe(true)
    expect(fields(container).every((field) => field.disabled)).toBe(true)

    await act(async () => {
      settle({ ok: true, schedule: makeSchedule() })
    })
    await waitFor(() => {
      expect(submitButton(container).disabled).toBe(true)
      expect(fields(container).every((field) => field.value === '')).toBe(true)
    })
  })
})
