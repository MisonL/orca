import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stewardReportPath } from '../dispatch/dispatch-plan'
import type { LedgerStore } from '../ledger/store'
import { git, NOW, seedTask, state, temporaryDirectory } from './runner.test-support'

/**
 * The seeds that need a real repository. Kept apart from `runner.test-support` so neither file
 * outgrows the `max-lines` budget: both write git history and a report file, which the judge reads
 * as the run's evidence.
 */

/**
 * An ended run whose evidence is acceptable: a real repository with one committed change, one
 * `command` event and a report file naming this run. This is the only seed that can pass the judge;
 * `reportCommands` overrides what the report claims, which is how a refusal is seeded.
 */
export function seedPassingRun(
  runId: string,
  reportCommands: { command: string; exitCode: number }[] = [{ command: 'pnpm test', exitCode: 0 }]
): void {
  seedTask(state.store, 1)
  // A run this seed is handed (the plan-less `seedPlanlessRun`) already exists: its evidence is added
  // to it rather than a second row started under the same id.
  const alreadyRecorded = state.store.getRun(runId)
  const repo = temporaryDirectory('steward-runner-repo-')
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  if (alreadyRecorded === null) {
    state.store.startRun({
      id: runId,
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: repo,
      environmentId: repo,
      ptyId: 'pty-1',
      worktreeId: '/w',
      baseSha: git(repo, ['rev-parse', 'HEAD'])
    })
  }
  mkdirSync(dirname(join(repo, 'src/a.ts')), { recursive: true })
  writeFileSync(join(repo, 'src/a.ts'), '1\n')
  git(repo, ['add', 'src/a.ts'])
  git(repo, ['commit', '-q', '-m', 'work'])
  state.store.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
    at: NOW
  })
  const reportPath = stewardReportPath(repo, runId)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(
    reportPath,
    JSON.stringify({
      runId,
      summary: 'done',
      commands: reportCommands,
      risks: ''
    })
  )
  state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
}

/**
 * A session started by hand that left a report: a real repository, a `command` event, and a report
 * file naming the run, on a task row whose `acceptanceJson` is null. The judge cannot settle it — no
 * criterion exists — which is the shape the boot sweep used to turn into a card per run.
 */
export function seedUnplannedPassingRun(target: LedgerStore, runId: string): void {
  target.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  target.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'pnpm test passes' })
  const repo = temporaryDirectory('steward-runner-repo-')
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  const baseSha = git(repo, ['rev-parse', 'HEAD'])
  writeFileSync(join(repo, 'work.ts'), '1\n')
  git(repo, ['add', 'work.ts'])
  git(repo, ['commit', '-q', '-m', 'work'])
  // The run's own directory is where both the evidence and the report file are read from.
  target.startRun({
    id: runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: repo,
    environmentId: repo,
    ptyId: 'pty-hand',
    worktreeId: '/w',
    baseSha
  })
  target.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  target.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
    at: NOW
  })
  const reportPath = stewardReportPath(repo, runId)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(
    reportPath,
    JSON.stringify({
      runId,
      summary: 'done',
      commands: [{ command: 'pnpm test', exitCode: 0 }],
      risks: ''
    })
  )
  target.finishRun(runId, 'finished', NOW, {
    kind: 'finished',
    payload: JSON.stringify({
      source: 'pty-exit',
      ptyId: 'pty-hand',
      code: 0,
      cause: { kind: 'exited', exitCode: 0 }
    }),
    at: NOW
  })
}
