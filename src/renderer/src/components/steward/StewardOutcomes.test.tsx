// @vitest-environment happy-dom

/**
 * 成果段's screen contract (design §10): two sections, fixed ordering, no invented numbers.
 *
 * The tests are about what a person can *check*, not about looks: the state label of every row, the
 * order inside a project, that in-progress work never appears in the outcomes list, and that an empty
 * ledger renders nothing at all (the same silence rule the briefing follows).
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutcomeRow } from '../../../../shared/steward-outcome-projection'
import { StewardOutcomes } from './StewardOutcomes'

afterEach(() => {
  cleanup()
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
    expect(screen.getByText('已验收')).toBeTruthy()
    expect(screen.getByText('等你过目')).toBeTruthy()
    expect(screen.getByText('已放弃')).toBeTruthy()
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
    expect(headings).toEqual(['成果', '进行中'])
    const lists = [...container.querySelectorAll('ul.steward-outcomes-list')]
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
    expect(screen.getByText(/2 个文件 \+7\/−1/)).toBeTruthy()
    expect(screen.getByText(/5 条验收命令/)).toBeTruthy()
    expect(screen.getByText(/steward\/abc12345/)).toBeTruthy()
  })

  it('marks a retrying row with the attempt number', () => {
    render(
      <StewardOutcomes rows={[row({ state: 'retrying', attempt: 2 })]} projectName={projectName} />
    )
    expect(screen.getByText('第 2 次')).toBeTruthy()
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
})
