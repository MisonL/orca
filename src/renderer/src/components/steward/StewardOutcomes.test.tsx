// @vitest-environment happy-dom

/**
 * 成果段's screen contract (design §10): two sections, fixed ordering, no invented numbers.
 *
 * The tests are about what a person can *check*, not about looks: the state label of every row, the
 * order inside a project, that in-progress work never appears in the outcomes list, and that an empty
 * ledger renders nothing at all (the same silence rule the briefing follows).
 *
 * Wording is the window's, not the build's: the English copy is the translate() fallback, and the
 * Chinese wording comes from the zh catalog. A Chinese literal in the fallback is how the 第八十二批
 * review found 成果段 rendering in Chinese inside an English window — the zh test below pins that
 * every one of those strings is a catalog entry, not a hardcoded default.
 */

import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { i18n } from '@/i18n/i18n'
import type { OutcomeRow } from '../../../../shared/steward-outcome-projection'
import { StewardOutcomes } from './StewardOutcomes'

afterEach(async () => {
  cleanup()
  if (i18n.language !== 'en') {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})

function row(overrides: Partial<OutcomeRow> = {}): OutcomeRow {
  return {
    projectId: 'project-1',
    taskId: 'task-1',
    title: '把登录页改成两步验证',
    state: 'accepted',
    attempt: 1,
    evidence: { commands: 2, filesChanged: 3, insertions: 40, deletions: 5 },
    branch: 'steward/abc12345',
    prUrl: null,
    ...overrides
  }
}

const projectName = (projectId: string): string => (projectId === 'project-1' ? 'orca' : projectId)

describe('StewardOutcomes', () => {
  it('renders nothing for an empty ledger', () => {
    const { container } = render(<StewardOutcomes rows={[]} projectName={projectName} />)
    expect(container.firstChild).toBeNull()
  })

  it('labels every state with its own word', () => {
    render(
      <StewardOutcomes
        rows={[
          row({ taskId: 'a', state: 'accepted' }),
          row({ taskId: 'b', state: 'awaiting-review' }),
          row({ taskId: 'c', state: 'abandoned' })
        ]}
        projectName={projectName}
      />
    )
    expect(screen.getByText('Accepted')).toBeTruthy()
    expect(screen.getByText('Awaiting your review')).toBeTruthy()
    expect(screen.getByText('Abandoned')).toBeTruthy()
  })

  it('keeps in-progress work out of the outcomes list', () => {
    const { container } = render(
      <StewardOutcomes
        rows={[
          row({ taskId: 'a', title: 'done work', state: 'accepted' }),
          row({ taskId: 'b', title: 'live work', state: 'running' }),
          row({ taskId: 'c', title: 'retry work', state: 'retrying', attempt: 2 })
        ]}
        projectName={projectName}
      />
    )
    const headings = [...container.querySelectorAll('h3')].map((h) => h.textContent)
    expect(headings).toEqual(['Outcomes', 'In progress'])
    const lists = [...container.querySelectorAll('ul')]
    const outcomesText = lists[0]?.textContent ?? ''
    const inProgressText = lists[1]?.textContent ?? ''
    expect(outcomesText).toContain('done work')
    expect(outcomesText).not.toContain('live work')
    expect(inProgressText).toContain('live work')
    expect(inProgressText).toContain('retry work')
  })

  it('shows the evidence numbers, and only the ones the ledger recorded', () => {
    render(
      <StewardOutcomes
        rows={[row({ evidence: { commands: 5, filesChanged: 2, insertions: 7, deletions: 1 } })]}
        projectName={projectName}
      />
    )
    expect(screen.getByText(/2 files \+7\/−1/)).toBeTruthy()
    expect(screen.getByText(/5 verification commands/)).toBeTruthy()
    expect(screen.getByText(/steward\/abc12345/)).toBeTruthy()
  })

  it('counts a single file and a single command in the singular', () => {
    render(
      <StewardOutcomes
        rows={[
          row({
            branch: null,
            evidence: { commands: 1, filesChanged: 1, insertions: 1, deletions: 0 }
          })
        ]}
        projectName={projectName}
      />
    )
    expect(screen.getByText('1 file +1/−0 · 1 verification command')).toBeTruthy()
    expect(screen.queryByText(/1 files/)).toBeNull()
    expect(screen.queryByText(/1 verification commands/)).toBeNull()
  })

  it('marks a retrying row with the attempt number', () => {
    render(
      <StewardOutcomes rows={[row({ state: 'retrying', attempt: 2 })]} projectName={projectName} />
    )
    expect(screen.getByText('Attempt 2')).toBeTruthy()
  })

  it('groups rows under their project name', () => {
    render(
      <StewardOutcomes
        rows={[
          row({ projectId: 'project-1', taskId: 'a' }),
          row({ projectId: 'other', taskId: 'b' })
        ]}
        projectName={projectName}
      />
    )
    expect(screen.getByText('orca')).toBeTruthy()
    expect(screen.getByText('other')).toBeTruthy()
  })

  it('renders the section in Chinese when the window is in Chinese', async () => {
    // The zh wording must come from the catalog; a hardcoded Chinese fallback would also pass a
    // naive assertion while leaking the same text into English windows — so the English tests above
    // are the other half of this pin.
    await act(async () => {
      await i18n.changeLanguage('zh')
    })
    render(
      <StewardOutcomes
        rows={[
          row({ taskId: 'a', state: 'accepted' }),
          row({ taskId: 'b', state: 'awaiting-review' })
        ]}
        projectName={projectName}
      />
    )
    expect(screen.getByText('已验收')).toBeTruthy()
    expect(screen.getByText('等你过目')).toBeTruthy()
    expect(screen.getByText('成果')).toBeTruthy()
    expect(screen.queryByText('Accepted')).toBeNull()
  })
})
