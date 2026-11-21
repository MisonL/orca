// @vitest-environment happy-dom

/**
 * 预算 (§9): the block that turns the dollar gate on and sets its figures.
 *
 * The rules pinned here are the ones a person would notice being wrong: the switch never invents
 * numbers (an enabled block with none keeps the design's $1 / $5 / $60), numbers commit when the
 * field is left rather than mid-word, an empty field means “take the default” (the key is absent),
 * and “no cap” is `null` — not zero, which would refuse every dispatch.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { StewardBudgetSettings } from '../../../../shared/steward-settings-types'
import { StewardBudgetSetting } from './steward-budget-setting'

let onChange: Mock<(next: StewardBudgetSettings) => void>

/** A controlled host: every write flows back as the new props, like the page's settings store. */
function Harness({ initial }: { initial: StewardBudgetSettings | undefined }): React.JSX.Element {
  const [budget, setBudget] = useState(initial)
  return (
    <StewardBudgetSetting
      budget={budget}
      onChange={(next) => {
        onChange(next)
        setBudget(next)
      }}
    />
  )
}

function renderBlock(initial: StewardBudgetSettings | undefined) {
  return render(<Harness initial={initial} />)
}

function numbers(container: HTMLElement): HTMLInputElement[] {
  return [...container.querySelectorAll('input[type="number"]')] as HTMLInputElement[]
}

/** The four checkboxes, in render order: enable, project “no cap”, overall “no cap”. */
function checkboxes(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll('button[role="checkbox"]')] as HTMLElement[]
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  onChange = vi.fn()
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('StewardBudgetSetting switch', () => {
  it('starts off for a profile that never configured a budget, and turns the block on', () => {
    const { container } = renderBlock(undefined)
    const [enabled] = checkboxes(container)
    expect(enabled?.getAttribute('aria-checked')).toBe('false')
    // Nothing to set while money is not being capped.
    expect(numbers(container)).toHaveLength(0)

    fireEvent.click(enabled as HTMLElement)
    // Mutation: write “the defaults” as numbers → a stored $1/$5/$60 that later edits cannot tell
    // apart from someone's own choices.
    expect(onChange).toHaveBeenCalledWith({ enabled: true })
    expect(numbers(container)).toHaveLength(3)
  })

  it('keeps the stored figures when the switch flips', () => {
    const { container } = renderBlock({
      enabled: false,
      estimatedUsdPerAttempt: 2,
      projectUsdCapPerDay: null
    })

    fireEvent.click(checkboxes(container)[0] as HTMLElement)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      estimatedUsdPerAttempt: 2,
      projectUsdCapPerDay: null
    })
    // The stored “no cap” comes back as the ticked box and a disabled field, not as a number.
    expect(checkboxes(container)[1]?.getAttribute('aria-checked')).toBe('true')
    expect(numbers(container)[1]?.disabled).toBe(true)
  })
})

describe('StewardBudgetSetting numbers', () => {
  it('commits a typed figure on blur, not on each keystroke', () => {
    const { container } = renderBlock({ enabled: true })
    const [estimate] = numbers(container)

    fireEvent.change(estimate as HTMLInputElement, { target: { value: '2.5' } })
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.blur(estimate as HTMLInputElement)
    expect(onChange).toHaveBeenCalledWith({ enabled: true, estimatedUsdPerAttempt: 2.5 })
  })

  it('treats an emptied field as the design’s default', () => {
    const { container } = renderBlock({ enabled: true, estimatedUsdPerAttempt: 2 })
    const [estimate] = numbers(container)

    fireEvent.change(estimate as HTMLInputElement, { target: { value: '' } })
    fireEvent.blur(estimate as HTMLInputElement)
    // Mutation: write `0` for an empty field → every dispatch is booked at zero and the gate is off
    // in everything but name.
    expect(onChange).toHaveBeenCalledWith({ enabled: true })
  })

  it('never writes nonsense, and snaps the field back to the stored figure', async () => {
    const { container } = renderBlock({ enabled: true, estimatedUsdPerAttempt: 2 })
    const [estimate] = numbers(container)

    fireEvent.change(estimate as HTMLInputElement, { target: { value: '-3' } })
    fireEvent.blur(estimate as HTMLInputElement)
    expect(onChange).not.toHaveBeenCalled()
    await waitFor(() => {
      expect((numbers(container)[0] as HTMLInputElement).value).toBe('2')
    })
  })

  it('writes a cap as null when “no cap” is ticked, and drops the key when unticked', () => {
    const { container } = renderBlock({ enabled: true })
    const [, projectNoCap] = checkboxes(container)

    fireEvent.click(projectNoCap as HTMLElement)
    // Mutation: write 0 instead of null → the project's cap is reached before any dispatch starts.
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, projectUsdCapPerDay: null })
    expect(numbers(container)[1]?.disabled).toBe(true)

    onChange.mockClear()
    fireEvent.click(checkboxes(container)[1] as HTMLElement)
    // Unticking removes the key: absent is "use the design's figure", not "keep no cap".
    expect(onChange).toHaveBeenCalledWith({ enabled: true })
    expect(numbers(container)[1]?.disabled).toBe(false)
  })
})
