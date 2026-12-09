/**
 * A refused look, and a look that passes (M5 §4.6, §4.8): a refused look report is terminal on the
 * spot — the task's attempt budget does not matter, because a look has no automatic replacement —
 * and a look whose evidence passed releases its origin claim even though `evidence-passed` is not an
 * ending the ledger's releasing set knows. Non-look tasks keep both behaviors byte for byte.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { stewardReportPath } from '../dispatch/dispatch-plan'
import type { RouterRunner } from './runner'
import { seedPassingRun } from './runner-repos.test-support'
import { runEnded } from './runner-runs.test-support'
import * as s from './runner.test-support'
import { buildSnapshot } from './snapshot'

const { NOW, git, makeRunner, tick, temporaryDirectory } = s

const LOOK_ORIGIN = 'look:p1:2026-12-09'
const GITHUB_ORIGIN = 'gh:github.com:acme/app:issue:12'

/** The look trigger the schedule mints (M5 §4.1). */
function lookTrigger(): RouterTrigger {
  return {
    kind: 'external',
    id: 'external:look:p1:2026-12-09',
    projectId: 'p1',
    source: 'look-around',
    summary: 'the daily read-only look',
    rawRef: { source: 'look-around', externalId: LOOK_ORIGIN },
    plannedAt: null,
    originKey: LOOK_ORIGIN
  }
}

/** One GitHub event for the non-look control. */
const githubTrigger: RouterTrigger = {
  kind: 'external',
  id: `external:${GITHUB_ORIGIN}:a`,
  projectId: 'p1',
  source: 'github',
  summary: 'issue 12 asks for a fix',
  rawRef: { source: 'github', externalId: `${GITHUB_ORIGIN}:a` },
  plannedAt: null,
  originKey: GITHUB_ORIGIN
}

/** The trigger delivered when a run ends with a provable exit. */
function endedTrigger(runId: string): RouterTrigger {
  return {
    kind: 'run-ended',
    id: `run:${runId}:inc1:exit:0`,
    projectId: 'p1',
    runId,
    cause: 'exited',
    exitCode: 0
  }
}

/** A project whose checkout is a real repository, at a path the temp cleanup owns. */
function seedRepoProject(): string {
  const base = temporaryDirectory('steward-look-settle-')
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

/**
 * Dispatch a look and leave the evidence shape a worker would: one recorded `pnpm test` command and
 * a report claiming `reportCommands`. The look runs in the project checkout, so its report file
 * lives there; a readonly task is never judged on its change set, so no commit is needed.
 */
async function dispatchedLook(
  r: RouterRunner,
  repo: string,
  reportCommands: { command: string; exitCode: number }[]
): Promise<string> {
  await r.submit(lookTrigger())
  const run = s.state.store.listRuns().at(-1)
  const runId = run?.id ?? ''
  s.state.store.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
    at: NOW
  })
  const reportPath = stewardReportPath(repo, runId)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(
    reportPath,
    JSON.stringify({ runId, summary: 'looked around', commands: reportCommands, risks: '' })
  )
  s.state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
  return runId
}

describe('a refused look (M5 §4.6)', () => {
  it('settles failed on the spot, with no replacement attempt and nothing queued', async () => {
    const r = makeRunner()
    const repo = seedRepoProject()
    // The report claims a command the ledger never recorded, so the report is refused. The task's
    // attempt count is 1 (the dispatch counted it), i.e. the budget a plain task would retry within.
    const runId = await dispatchedLook(r, repo, [{ command: 'pnpm build', exitCode: 0 }])

    await r.submit(endedTrigger(runId))

    // Mutation: judge a refused look by `attemptsRemain` alone → a replacement dispatches beside it.
    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.store.getOutcome(runId)?.outcome).toBe('failed')
    const settlement = s.state.store.listDecisions().at(-1)
    expect(settlement).toMatchObject({
      rule: 'accept-report',
      verdict: { kind: 'accept' },
      produced: { outcome: 'failed' }
    })
    // And nothing waits in the queue for a later tick to pick up.
    expect((await buildSnapshot(s.state.store, tick(1), NOW)).deferred).toEqual([])
  })

  it('leaves a plain task the retry its attempt budget allows', async () => {
    const r = makeRunner()
    s.seedProject()
    seedPassingRun('r1', [{ command: 'pnpm build', exitCode: 0 }])

    await r.submit(runEnded('r1'))

    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r1' })
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('rejected')
  })
})

describe('a look that passed its evidence (M5 §4.8)', () => {
  it('releases the origin claim the passing settlement leaves behind', async () => {
    const r = makeRunner()
    const repo = seedRepoProject()
    const runId = await dispatchedLook(r, repo, [{ command: 'pnpm test', exitCode: 0 }])
    // The dispatch took the day's slot on the object; `hasOriginClaim` is the ledger's own answer.
    expect(s.state.store.hasOriginClaim('p1', LOOK_ORIGIN)).toBe(true)

    await r.submit(endedTrigger(runId))

    expect(s.state.store.getOutcome(runId)?.outcome).toBe('evidence-passed')
    // Mutation: release only through the ledger's releasing set → `evidence-passed` keeps the claim,
    // and tomorrow's look merges into a task nobody owes an answer.
    expect(s.state.store.hasOriginClaim('p1', LOOK_ORIGIN)).toBe(false)
  })

  it("keeps a plain task's claim on evidence-passed, exactly as before", async () => {
    const r = makeRunner()
    const repo = seedRepoProject()
    await r.submit(githubTrigger)
    const run = s.state.store.listRuns().at(-1)
    const runId = run?.id ?? ''
    // A non-readonly task must show non-documentation work, so commit one before the run ends.
    writeFileSync(join(run?.cwd ?? repo, 'src-work.ts'), '1\n')
    git(run?.cwd ?? repo, ['add', '.'])
    git(run?.cwd ?? repo, ['commit', '-q', '-m', 'work'])
    s.state.store.appendEvent({
      runId,
      kind: 'command',
      payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
      at: NOW
    })
    const reportPath = stewardReportPath(run?.cwd ?? repo, runId)
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(
      reportPath,
      JSON.stringify({
        runId,
        summary: 'fixed',
        commands: [{ command: 'pnpm test', exitCode: 0 }],
        risks: ''
      })
    )
    s.state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })

    await r.submit(endedTrigger(runId))

    expect(s.state.store.getOutcome(runId)?.outcome).toBe('evidence-passed')
    // Isolation: changing the releasing set itself would free this object before a person answered.
    expect(s.state.store.hasOriginClaim('p1', GITHUB_ORIGIN)).toBe(true)
  })
})
