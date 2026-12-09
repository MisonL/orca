/**
 * The seeds the look tests share (M5): the trigger the schedule mints, a project whose checkout is a
 * real repository, and a look dispatched through the loop with the evidence a worker would leave.
 * Kept in a support file so the card-exemption and settlement cases seed one shape, not two.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { stewardReportPath } from '../dispatch/dispatch-plan'
import type { RouterRunner } from './runner'
import { git, state, temporaryDirectory } from './runner.test-support'

/** The object key a day's look claims (M5 §4.1): one slot per project per day. */
export const LOOK_ORIGIN = 'look:p1:2026-12-09'

/** The look trigger the schedule mints: the fourth external source. */
export function lookTrigger(): RouterTrigger {
  return {
    kind: 'external',
    id: `external:${LOOK_ORIGIN}`,
    projectId: 'p1',
    source: 'look-around',
    summary: 'the daily read-only look',
    rawRef: { source: 'look-around', externalId: LOOK_ORIGIN },
    plannedAt: null,
    originKey: LOOK_ORIGIN
  }
}

/** A project whose checkout is a real repository, at a path the temp cleanup owns. */
export function seedLookRepoProject(): string {
  const base = temporaryDirectory('steward-look-repo-')
  const repo = join(base, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  state.store.upsertProject({
    id: 'p1',
    worktreeId: repo,
    kind: 'git',
    permissionLevel: 'standard'
  })
  return repo
}

/**
 * Dispatch a look and leave the evidence shape a worker would: recorded `pnpm test` command events
 * and a report claiming `reportCommands`. The look runs in the project checkout, so its report file
 * lives there; a readonly task is never judged on its change set, so no commit is needed.
 * `extraEventKinds` are appended before the run ends (an `evidence-bypass`, most of all).
 */
export async function dispatchLook(
  r: RouterRunner,
  repo: string,
  reportCommands: { command: string; exitCode: number }[],
  extraEventKinds: 'evidence-bypass'[] = []
): Promise<string> {
  await r.submit(lookTrigger())
  const runId = state.store.listRuns().at(-1)?.id ?? ''
  state.store.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
    at: Date.now()
  })
  for (const kind of extraEventKinds) {
    state.store.appendEvent({ runId, kind, payload: '{}', at: Date.now() })
  }
  const reportPath = stewardReportPath(repo, runId)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(
    reportPath,
    JSON.stringify({ runId, summary: 'looked around', commands: reportCommands, risks: '' })
  )
  state.store.finishRun(runId, 'finished', Date.now(), {
    kind: 'finished',
    payload: '{}',
    at: Date.now()
  })
  return runId
}

/** The trigger delivered when a run ends with a provable exit. */
export function endedTrigger(
  runId: string,
  over: { cause?: string; exitCode?: number | null } = {}
): RouterTrigger {
  const cause = over.cause ?? 'exited'
  const exitCode = over.exitCode === undefined ? 0 : over.exitCode
  return {
    kind: 'run-ended',
    id: `run:${runId}:inc1:${exitCode === null ? `cause:${cause}` : `exit:${String(exitCode)}`}`,
    projectId: 'p1',
    runId,
    cause,
    exitCode
  }
}
