import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import { openLedger } from '../ledger/store'
import type SyncDatabase from '../../sqlite/sync-database'
import type { StewardRunSummary } from '../ledger/types'
import { stewardReportPath } from '../dispatch/dispatch-plan'
import { collectChangedFiles } from './changed-files'
import { collectEvidence, commandsMatch, readWorkerReportRead } from './evidence'

/**
 * The evidence chain (design §2.3), exercised against a real git repository and a real ledger file:
 * every source of the change set is one git command away, so a mock would only retype the design.
 */

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

afterEach(() => {
  for (const store of openStores.splice(0)) {
    store.close()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

/** A real repository with one initial commit, so HEAD is a sha the run can be based on. */
function makeTempRepo(): string {
  const repo = temporaryDirectory('steward-evidence-')
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  return repo
}

function commitFile(repo: string, file: string, content: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), content)
  git(repo, ['add', file])
  git(repo, ['commit', '-q', '-m', `add ${file}`])
}

function headSha(repo: string): string {
  return git(repo, ['rev-parse', 'HEAD'])
}

const makeStore = (): LedgerStore => openLedger(join(temporaryDirectory('steward-ledger-'), 'l.db'))

function openTrackedStore(): LedgerStore {
  const store = makeStore()
  openStores.push(store)
  return store
}

/**
 * The structured acceptance lives on the task, and `beginAttemptRun` only writes it when it creates
 * the task; a second run in the same ledger (or one seeded through `startRun`) needs it written the
 * same way, through the connection the store owns.
 */
function setAcceptance(store: LedgerStore, taskId: string, acceptanceJson: string): void {
  const db = (store as unknown as { db: SyncDatabase }).db
  db.prepare('UPDATE steward_tasks SET acceptanceJson = ? WHERE id = ?').run(acceptanceJson, taskId)
}

function seedRun(
  store: LedgerStore,
  run: {
    id: string
    cwd: string
    baseSha?: string | null
    ptyId?: string
    state?: 'running' | 'finished'
  }
): StewardRunSummary {
  store.upsertProject({ id: 'p1', worktreeId: 'w1', kind: 'git', permissionLevel: 'standard' })
  if (store.listTasks().every((task) => task.projectId !== 'p1')) {
    store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a' })
  }
  store.startRun({
    id: run.id,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    agentCommand: 'claude',
    agentArgs: '',
    agentEnv: {},
    cwd: run.cwd,
    environmentId: run.cwd,
    ptyId: run.ptyId ?? `pty-${run.id}`,
    worktreeId: 'w1',
    baseSha: run.baseSha ?? null
  })
  if (run.state === 'finished') {
    store.finishRun(run.id, 'finished')
  }
  const row = store.getRun(run.id)
  if (row === null) {
    throw new Error(`seeded run ${run.id} missing`)
  }
  return row
}

function writeReport(
  run: { id: string; cwd: string },
  report: Record<string, unknown> | string
): void {
  const path = stewardReportPath(run.cwd, run.id)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof report === 'string' ? report : JSON.stringify(report))
}

describe('readWorkerReportRead', () => {
  it('reads a worker report and rejects a malformed one', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    writeReport(run, {
      runId: run.id,
      summary: 'ok',
      commands: [{ command: 'pnpm test', exitCode: 0 }],
      risks: ''
    })
    expect(readWorkerReportRead(store, run).report).toMatchObject({ summary: 'ok' })

    writeReport(run, { runId: 'other', summary: 'ok', commands: [], risks: '' })
    expect(readWorkerReportRead(store, run).report).toBeNull()
  })

  it('rejects a wrong shape and a missing file', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    // Nothing there: no report, and nothing lost reading it.
    expect(readWorkerReportRead(store, run)).toEqual({ report: null, unreadable: false })
    writeReport(run, 'not json')
    expect(readWorkerReportRead(store, run).report).toBeNull()
    writeReport(run, { runId: run.id, summary: 'ok', commands: [{ command: 1 }], risks: '' })
    expect(readWorkerReportRead(store, run).report).toBeNull()
  })

  it('keeps a risks list as the report it is', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    // A plural key invites a list, and a worker's report whose only list-shaped field is `risks` is
    // still the delivered report it claims to be: the items become one passage, nothing is dropped.
    writeReport(run, {
      runId: run.id,
      summary: 'ok',
      commands: [{ command: 'pnpm test', exitCode: 0 }],
      risks: ['no remote', 'gh unavailable']
    })
    expect(readWorkerReportRead(store, run).report).toMatchObject({
      risks: 'no remote\ngh unavailable'
    })
  })

  it('rejects a risks list that is not all text', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    // Tolerating the list form is reading the field the worker wrote, not accepting anything: a list
    // of non-text is a shape the judge has no way to render, so it stays no report.
    writeReport(run, { runId: run.id, summary: 'ok', commands: [], risks: ['ok', 42] })
    expect(readWorkerReportRead(store, run).report).toBeNull()
  })

  it('writes one report event, however often it is read', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    writeReport(run, { runId: run.id, summary: 'ok', commands: [], risks: '' })

    expect(readWorkerReportRead(store, run).report).not.toBeNull()
    expect(readWorkerReportRead(store, run).report).not.toBeNull()

    const reports = store.listEvents(run.id).filter((event) => event.kind === 'report')
    expect(reports).toHaveLength(1)
    expect(JSON.parse(reports[0].payload)).toMatchObject({ summary: 'ok' })
  })

  it('records a rewritten report as a new event, and the ledger keeps the history', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    writeReport(run, { runId: run.id, summary: 'first', commands: [], risks: '' })
    await collectEvidence(store, run)
    writeReport(run, { runId: run.id, summary: 'first', commands: [], risks: '' })
    await collectEvidence(store, run)
    writeReport(run, { runId: run.id, summary: 'second', commands: [], risks: '' })

    expect((await collectEvidence(store, run)).report).toMatchObject({ summary: 'second' })

    const summaries = store
      .listEvents(run.id)
      .filter((event) => event.kind === 'report')
      .map((event) => JSON.parse(event.payload).summary)
    expect(summaries).toEqual(['first', 'second'])
  })

  it('tells a report that is not there from one it cannot read', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-cwd-') })
    expect((await collectEvidence(store, run)).reportUnreadable).toBe(false)

    // A directory where the report file belongs: it exists, and reading it fails with EISDIR.
    mkdirSync(stewardReportPath(run.cwd, run.id), { recursive: true })

    const evidence = await collectEvidence(store, run)
    expect(evidence.report).toBeNull()
    expect(evidence.reportUnreadable).toBe(true)
  })
})

describe('collectChangedFiles', () => {
  it('collects changed files by merging status, untracked and base..HEAD', async () => {
    const repo = makeTempRepo()
    commitFile(repo, 'a.ts', '1')
    commitFile(repo, 'd.ts', '1')
    writeFileSync(join(repo, 'a.ts'), '2')
    const base = headSha(repo)
    writeFileSync(join(repo, 'b.ts'), '1') // 未跟踪
    commitFile(repo, 'c.ts', '1')
    rmSync(join(repo, 'd.ts')) // 只删源码也是变更

    expect((await collectChangedFiles(repo, base)).paths.sort()).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
      'd.ts'
    ])
  })

  it('does not repeat a path every source names', async () => {
    const repo = makeTempRepo()
    writeFileSync(join(repo, 'new.ts'), '1')
    git(repo, ['add', 'new.ts'])

    expect((await collectChangedFiles(repo, headSha(repo))).paths).toEqual(['new.ts'])
  })

  it('reads a path git would quote: spaces, non-ASCII, and an uncommitted edit to it', async () => {
    const repo = makeTempRepo()
    commitFile(repo, 'with space.ts', '1')
    const base = headSha(repo)
    writeFileSync(join(repo, 'with space.ts'), '2') // 已跟踪文件的未提交改动只能由 status 看到
    writeFileSync(join(repo, '新 文件.ts'), '1') // 未跟踪、含空格与非 ASCII

    expect((await collectChangedFiles(repo, base)).paths.sort()).toEqual([
      'with space.ts',
      '新 文件.ts'
    ])
  })

  it('reads a committed non-ASCII path git would quote', async () => {
    const repo = makeTempRepo()
    const base = headSha(repo)
    commitFile(repo, '文档/说明.md', '1')

    expect((await collectChangedFiles(repo, base)).paths.sort()).toEqual(['文档/说明.md'])
  })

  it('keeps both ends of a rename, committed and uncommitted', async () => {
    const repo = makeTempRepo()
    // The same body, so git reports each move as a rename rather than a delete plus an add.
    const body = Array.from({ length: 20 }, (_, line) => `export const line${line} = ${line}`).join(
      '\n'
    )
    commitFile(repo, 'old name.ts', body)
    commitFile(repo, 'work space.ts', `${body}\n// second`)
    const base = headSha(repo)
    // A committed rename (seen through base..HEAD) and an uncommitted one (status is its only source).
    git(repo, ['mv', 'old name.ts', 'renamed name.ts'])
    git(repo, ['commit', '-q', '-m', 'rename'])
    git(repo, ['mv', 'work space.ts', 'new name.ts'])

    // Both ends of each move are named: moving source changes it, and a move reported as a
    // collapse to the new path would lose the old one.
    expect((await collectChangedFiles(repo, base)).paths.sort()).toEqual([
      'new name.ts',
      'old name.ts',
      'renamed name.ts',
      'work space.ts'
    ])
  })

  it("does not count the steward's own report as a change", async () => {
    const repo = makeTempRepo()
    const base = headSha(repo)
    writeReport(
      { id: 'r1', cwd: repo },
      { runId: 'r1', summary: 'nothing changed', commands: [], risks: '' }
    )

    // 只写报告：没有别的改动，变更集为空。
    expect(await collectChangedFiles(repo, base)).toEqual({ paths: [], unreadable: false })
  })

  it('says the change set is incomplete when one read fails, and keeps what it read', async () => {
    const repo = makeTempRepo()
    writeFileSync(join(repo, 'edited.ts'), '1')

    // A base this repository does not hold: `diff` fails, `status` still answers.
    const unknownBase = await collectChangedFiles(repo, 'f'.repeat(40))

    expect(unknownBase.unreadable).toBe(true)
    expect(unknownBase.paths).toEqual(['edited.ts'])
  })

  it('is empty and unreadable for a non-repository', async () => {
    const plain = temporaryDirectory('steward-plain-')

    expect(await collectChangedFiles(plain, 'x')).toEqual({ paths: [], unreadable: true })
  })
})

describe('collectEvidence', () => {
  it('carries the commands, the report, the range and the bypass fact', async () => {
    const repo = makeTempRepo()
    const base = headSha(repo)
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: repo, baseSha: base, state: 'finished' })
    store.appendEvent({
      runId: run.id,
      kind: 'command',
      payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
      at: 1
    })
    store.appendEvent({
      runId: run.id,
      kind: 'evidence-bypass',
      payload: JSON.stringify({ command: 'pnpm test' }),
      at: 2
    })
    writeReport(run, { runId: run.id, summary: 'done', commands: [], risks: '' })
    writeFileSync(join(repo, 'made.ts'), '1')
    commitFile(repo, 'made.ts', '1')

    const evidence = await collectEvidence(store, run)

    expect(evidence.commandEvents).toEqual([
      { id: String(store.listEvents(run.id)[0].id), command: 'pnpm test', exitCode: 0 }
    ])
    expect(evidence.report).toMatchObject({ summary: 'done' })
    // The worker's own report is evidence about the run, never a change the run produced.
    expect(evidence.changedFiles).toEqual(['made.ts'])
    expect(evidence.changedFilesUnreadable).toBe(false)
    expect(evidence.reportUnreadable).toBe(false)
    expect(evidence.readonly).toBe(false)
    expect(evidence.baseSha).toBe(base)
    expect(evidence.resultSha).toBe(headSha(repo))
    expect(evidence.bypassDetected).toBe(true)
  })

  it('reads readonly from the acceptance, and says false when it cannot', async () => {
    const cwd = temporaryDirectory('steward-cwd-')
    const store = openTrackedStore()
    const readonlyRun = seedRun(store, { id: 'r1', cwd })
    setAcceptance(store, readonlyRun.taskId, JSON.stringify({ criteria: [], readonly: true }))
    expect((await collectEvidence(store, readonlyRun)).readonly).toBe(true)

    const brokenStore = openTrackedStore()
    const brokenRun = seedRun(brokenStore, { id: 'r2', cwd })
    setAcceptance(brokenStore, brokenRun.taskId, '{not json')
    const evidence = await collectEvidence(brokenStore, brokenRun)
    expect(evidence.readonly).toBe(false)
    expect(evidence.readonlyUnreadable).toBe(true)
  })

  it('marks a change set with no recorded base as incomplete', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: makeTempRepo() })

    const evidence = await collectEvidence(store, run)

    expect(evidence.changedFiles).toEqual([])
    expect(evidence.changedFilesUnreadable).toBe(true)
  })

  it('reports no base as an empty string and no result in a non-repository', async () => {
    const store = openTrackedStore()
    const run = seedRun(store, { id: 'r1', cwd: temporaryDirectory('steward-plain-') })

    const evidence = await collectEvidence(store, run)

    expect(evidence).toMatchObject({
      commandEvents: [],
      report: null,
      changedFiles: [],
      // A cwd outside any repository: nothing could be read, which is not "nothing changed".
      changedFilesUnreadable: true,
      baseSha: '',
      resultSha: '',
      bypassDetected: false
    })
  })
})

describe('commandsMatch', () => {
  it('matches a recorded shell-quoted line with the raw text a report quotes', async () => {
    expect(commandsMatch('node -e process.exit(3)', "node -e 'process.exit(3)'")).toBe(true)
    expect(commandsMatch('pnpm test', 'pnpm test')).toBe(true)
  })

  it('matches the same command quoted in two styles', async () => {
    expect(commandsMatch('node -e "a b"', "node -e 'a b'")).toBe(true)
    expect(commandsMatch('grep "x y" file', 'grep x\\ y file')).toBe(true)
  })

  it('does not match a different command, and keeps $(…) literal', () => {
    expect(commandsMatch('pnpm test', 'pnpm lint')).toBe(false)
    expect(commandsMatch('echo $(date)', "echo '$(date)'")).toBe(true)
    expect(commandsMatch('echo $(date)', 'echo $(pwd)')).toBe(false)
  })

  it('falls back to exact text when either side does not parse as a shell line', async () => {
    expect(commandsMatch("echo 'unclosed", "echo 'unclosed")).toBe(true)
    expect(commandsMatch("echo 'unclosed", 'echo unclosed')).toBe(false)
  })

  it('reconciles the mandated verify wrapper with the command the ledger records', () => {
    // The dispatch asks for every acceptance command to run as `orca steward verify -- <cmd>`, and
    // verify records the command it ran, without the wrapper. A report quoting the whole line the
    // worker typed names that same command, so it hits the record.
    expect(commandsMatch('orca steward verify -- git status', 'git status')).toBe(true)
    expect(commandsMatch('orca steward verify -- node -e "a b"', "node -e 'a b'")).toBe(true)
    // The reconciliation is for the mandated wrapper only, and it can never claim a command that was
    // not recorded: strip first, then match on equal terms.
    expect(commandsMatch('orca steward lint -- git status', 'git status')).toBe(false)
    expect(commandsMatch('orca steward verify -- pnpm lint', 'pnpm test')).toBe(false)
  })

  it('reconciles trailing shell plumbing the shell consumed before verify saw the command', () => {
    // The worker typed `verify -- cmd 2>&1`; the shell took the redirection and verify recorded
    // `cmd`, while the report quotes the line the worker typed. The head is the recorded command
    // and the tail is plumbing (a redirection or a pipeline), never a second command.
    expect(commandsMatch('git remote -v 2>&1', 'git remote -v')).toBe(true)
    expect(
      commandsMatch(
        'orca steward ledger decisions 2>&1 | head -60',
        'orca steward ledger decisions'
      )
    ).toBe(true)
    expect(commandsMatch('orca steward verify -- git status 2>&1', 'git status')).toBe(true)
    expect(commandsMatch('cmd 2> err.log', 'cmd')).toBe(true)
    expect(commandsMatch('cmd >out.txt', 'cmd')).toBe(true)
    expect(commandsMatch('cmd < in.txt', 'cmd')).toBe(true)
    expect(commandsMatch('cmd 2>/dev/null | head -5', 'cmd')).toBe(true)
    expect(commandsMatch("sh -c 'ls; cat x' 2>&1", "sh -c 'ls; cat x'")).toBe(true)
    expect(commandsMatch('cmd 2>err.log >out.log', 'cmd')).toBe(true)
    expect(commandsMatch('cmd 12>/dev/null', 'cmd')).toBe(true)
    expect(commandsMatch('cmd2>file', 'cmd2')).toBe(true)
    expect(commandsMatch('cmd > "a b.txt"', 'cmd')).toBe(true)
  })

  it('does not let chained, backgrounded or quoted plumbing match the head', () => {
    expect(commandsMatch('git status; rm -rf x', 'git status')).toBe(false)
    expect(commandsMatch('git status && echo hi', 'git status')).toBe(false)
    expect(commandsMatch('git status || true', 'git status')).toBe(false)
    expect(commandsMatch('git status &', 'git status')).toBe(false)
    expect(commandsMatch('git status | head; rm x', 'git status')).toBe(false)
    expect(commandsMatch('git status | head || true', 'git status')).toBe(false)
    expect(commandsMatch("echo '2>&1'", 'echo')).toBe(false)
    expect(commandsMatch("echo 'x > y'", 'echo x')).toBe(false)
    expect(commandsMatch('git status 2>&1', 'git diff')).toBe(false)
    expect(commandsMatch("git status 2>&1 'unclosed", 'git status')).toBe(false)
    // A redirect consumes one target; anything after it is an argument, not plumbing.
    expect(commandsMatch('npm test 2>/dev/null --coverage', 'npm test')).toBe(false)
    expect(commandsMatch('grep a>b log', 'grep a')).toBe(false)
    expect(commandsMatch("cmd > f 'x'", 'cmd')).toBe(false)
    // Process substitution expands into argv, so it was never shell-consumed plumbing.
    expect(commandsMatch('diff <(ls) <(ls)', 'diff')).toBe(false)
    // `&` before the operator is background (dash) or a redirect (bash); neither is plumbing.
    expect(commandsMatch('cmd &> file', 'cmd')).toBe(false)
  })
})
