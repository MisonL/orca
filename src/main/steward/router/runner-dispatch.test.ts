/**
 * Where a look runs and with what permission (M5 §4.2, §4.8): a look reads the project's own
 * checkout — a per-task worktree is pristine by construction, so it would show the worker a clean
 * tree instead of the workspace a person actually has — and every dispatch of a look task, the
 * human retry-once from a system card included, is pinned to `restricted`.
 */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { worktreesRoot } from '../worktree/per-task-worktree'
import { seedCard } from './runner-runs.test-support'
import * as s from './runner.test-support'

const { NOW, git, makeRunner, temporaryDirectory } = s

const ORIGIN = 'gh:github.com:acme/app:issue:12'

/** The look trigger the schedule mints (M5 §4.1): the fourth external source. */
function lookTrigger(): RouterTrigger {
  return {
    kind: 'external',
    id: 'external:look:p1:d1',
    projectId: 'p1',
    source: 'look-around',
    summary: 'the daily read-only look',
    rawRef: { source: 'look-around', externalId: 'look:p1:d1' },
    plannedAt: null,
    originKey: 'look:p1:d1'
  }
}

/** One GitHub event, the non-look control. */
const event = (distinct: string): RouterTrigger => ({
  kind: 'external',
  id: `external:${ORIGIN}:${distinct}`,
  projectId: 'p1',
  source: 'github',
  summary: 'issue 12 asks for a fix',
  rawRef: { source: 'github', externalId: `${ORIGIN}:${distinct}` },
  plannedAt: null,
  originKey: ORIGIN
})

/** The trigger row an adapter writes before handing the event to the router (C-M4-1). */
function record(distinct: string): void {
  s.state.store.recordTrigger({
    id: `look-row-${distinct}`,
    projectId: 'p1',
    source: 'github',
    externalId: `${ORIGIN}:${distinct}`,
    originKey: ORIGIN,
    summary: 'issue 12 asks for a fix',
    state: { kind: 'accepted' },
    at: NOW
  })
}

/**
 * A project whose checkout is a real repository, at a path the temp cleanup owns (the per-task
 * worktrees land beside it, inside the same temp directory). Returns the checkout's path.
 */
function seedRepoProject(): string {
  const base = temporaryDirectory('steward-look-workspace-')
  const repo = join(base, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  s.state.store.upsertProject({
    id: 'p1',
    worktreeId: repo,
    kind: 'git',
    permissionLevel: 'standard'
  })
  return repo
}

describe('where a look runs (M5 §4.2)', () => {
  it('dispatches a look into the project checkout, never into a per-task workspace', async () => {
    const r = makeRunner()
    const repo = seedRepoProject()
    await r.submit(lookTrigger())

    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({
      cwd: repo,
      worktreeId: repo,
      acceptance: { readonly: true }
    })
    // No `<repo>.steward/` grew beside the checkout: the per-task path was never entered for a look.
    expect(existsSync(worktreesRoot(repo))).toBe(false)
    // The identity rides the task row end-to-end (D-M5-3), not just the verdict's intent.
    expect(s.state.store.getTask(s.state.dispatched[0]?.taskId ?? '')?.source).toBe('look-around')

    record('g1')
    await r.submit(event('g1'))

    // Everything else still gets its own worktree beside the checkout (§7 unchanged). The worktree
    // tooling reports the resolved path (`/private/var/…` on macOS), so compare resolved spellings.
    expect(s.state.dispatched).toHaveLength(2)
    expect(s.state.dispatched[1]?.cwd.startsWith(realpathSync(worktreesRoot(repo)))).toBe(true)
    expect(s.state.store.getTask(s.state.dispatched[1]?.taskId ?? '')?.source).toBe('')
  })
})

describe('the permission a look task dispatch carries (M5 §4.8)', () => {
  it('pins a look task retry to restricted even when the intent asked for the project level', async () => {
    const r = makeRunner()
    s.seedProject('standard')
    // A look task whose run failed: the shape a system-card retry-once answers (T6 keeps those cards).
    const first = s.state.store.beginAttemptRun({
      decisionId: 1,
      taskId: 't-look',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: true }),
      attemptOf: null,
      worktreeId: '/w',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      taskSource: 'look-around'
    })
    s.state.store.finishRun(first.runId, 'failed', NOW, {
      kind: 'finished',
      payload: '{}',
      at: NOW
    })
    const card = seedCard({ runId: first.runId, kind: 'router-error' })

    await r.handleHumanAction({ action: 'retry-once', targetId: `event:${String(card.eventId)}` })

    // Mutation: hand `intent.permission` through unchanged → the retry runs with the project's level.
    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't-look', permission: 'restricted' })
    // The retry is the same task: its source survives the second attempt (D-M5-3).
    expect(s.state.store.getTask('t-look')).toMatchObject({
      source: 'look-around',
      attemptCount: 2
    })
  })

  it('leaves a plain task retry at the permission the intent asked for', async () => {
    const r = makeRunner()
    s.seedProject('standard')
    const first = s.state.store.beginAttemptRun({
      decisionId: 1,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false }),
      attemptOf: null,
      worktreeId: '/w',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    s.state.store.finishRun(first.runId, 'failed', NOW, {
      kind: 'finished',
      payload: '{}',
      at: NOW
    })
    const card = seedCard({ runId: first.runId, kind: 'router-error' })

    await r.handleHumanAction({ action: 'retry-once', targetId: `event:${String(card.eventId)}` })

    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', permission: 'standard' })
  })
})
