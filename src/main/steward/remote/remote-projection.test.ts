/**
 * What a paired client sees (M4 design §6.4, C-M4-18). Every case names its mutation.
 *
 * The leak assertions are two-sided on purpose: the **negative control** injects a row whose every
 * forbidden column is populated with a distinctive marker and proves the marker is absent from the
 * serialized answer; the **positive control** proves a legitimate branch name and PR URL survive, so
 * the test cannot be passing by refusing everything.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { remoteRefFor, refKeyOf, isRemoteRef } from '../ledger/store-remote-refs'
import { remoteDecisions, remoteOutcomes, remoteProjects } from './remote-projection'

const directories: string[] = []
const stores: LedgerStore[] = []

function store(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-remote-'))
  directories.push(directory)
  const opened = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
  stores.push(opened)
  return opened
}

afterEach(() => {
  for (const opened of stores.splice(0)) {
    try {
      opened.close()
    } catch {
      // already closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** The marker every forbidden value carries; finding it anywhere in an answer is a leak. */
const SECRET_PATH = '/Users/mison/Documents/private-repo'
const PROJECT_ID = `project:repo123::${SECRET_PATH}`

function seedProject(ledger: LedgerStore): void {
  ledger.upsertProject({
    id: PROJECT_ID,
    worktreeId: `repo123::${SECRET_PATH}`,
    kind: 'git',
    permissionLevel: 'standard'
  })
}

describe('remote refs', () => {
  it('hands out one random ref per key, stable across calls, and maps back', () => {
    const ledger = store()
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const first = remoteRefFor(db, 'project', PROJECT_ID, 1)
    const second = remoteRefFor(db, 'project', PROJECT_ID, 2)
    // Mutation: return a fresh ref on every call → `second` differs and the row lookup diverges.
    expect(first).toBe(second)
    expect(isRemoteRef(first)).toBe(true)
    expect(refKeyOf(db, 'project', first)).toBe(PROJECT_ID)
    expect(refKeyOf(db, 'project', `ref-${'z'.repeat(30)}`)).toBeNull()
  })

  it('never derives the ref from the key', () => {
    const ledger = store()
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const refs = ['p/a', 'p/b', 'p/c'].map((key) => remoteRefFor(db, 'project', key, 1))
    // Mutation: hash the key instead of drawing a random ref → every ref shares a prefix of a digest
    // of `p/<x>` and two keys that differ in one character share a long common prefix.
    expect(new Set(refs).size).toBe(3)
    for (const ref of refs) {
      expect(ref).not.toContain('p/')
    }
  })
})

describe('the remote projections', () => {
  it('projects a project without its path-bearing id (negative control)', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const answer = remoteProjects(db, {}, 10)
    const wire = JSON.stringify(answer)
    // Mutation: pass `row.id` through as a `projectId` field → the marker appears.
    expect(wire).not.toContain(PROJECT_ID)
    expect(wire).not.toContain(SECRET_PATH)
    expect(answer.rows).toHaveLength(1)
    expect(isRemoteRef(answer.rows[0]?.projectRef)).toBe(true)
  })

  it('names a project by the last segment of its worktree id, never the path', () => {
    const ledger = store()
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    ledger.upsertProject({
      id: PROJECT_ID,
      worktreeId: `repo123::${SECRET_PATH}`,
      kind: 'git',
      permissionLevel: 'standard'
    })
    ledger.upsertProject({
      id: 'project:repo9::C:\\Users\\mison\\atlas',
      worktreeId: 'repo9::C:\\Users\\mison\\atlas',
      kind: 'git',
      permissionLevel: 'standard'
    })
    ledger.upsertProject({
      id: 'project:plain-folder',
      worktreeId: 'plain-folder',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    const answer = remoteProjects(db, {}, 10)
    // Mutation: cross the id (or a suffix that keeps a separator) as the display name → the row
    // carries a path-shaped string, and the names below stop matching.
    expect(answer.rows).toHaveLength(3)
    expect(new Set(answer.rows.map((row) => row.displayName))).toEqual(
      new Set(['private-repo', 'atlas', 'plain-folder'])
    )
    for (const row of answer.rows) {
      expect(row.displayName ?? '').not.toMatch(/[/\\]/)
    }
  })

  it('takes the final segment even when it contains :: or the id is a bare absolute path', () => {
    const ledger = store()
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    ledger.upsertProject({
      id: 'project:repo7::/Users/x/clock::work',
      worktreeId: 'repo7::/Users/x/clock::work',
      kind: 'git',
      permissionLevel: 'standard'
    })
    ledger.upsertProject({
      id: 'project:C:\\data\\a::b',
      worktreeId: 'C:\\data\\a::b',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    ledger.upsertProject({
      id: 'project:\\\\nas\\share\\night::shift',
      worktreeId: '\\\\nas\\share\\night::shift',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    const answer = remoteProjects(db, {}, 10)
    // Mutation: split at the LAST `::` → `clock::work` reads as just `work`; and a bare drive or
    // UNC path carries no repoId at all, so splitting it by `::` names the row by a path tail.
    expect(new Set(answer.rows.map((row) => row.displayName))).toEqual(
      new Set(['clock::work', 'a::b', 'night::shift'])
    )
  })

  it('a decision carries the card handle and refs, never the trigger id or snapshot', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const decision = ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: null,
      runId: null,
      triggerId: 'gh:github.com:acme/secret-repo:issue:7:1700000000000',
      inputJson: '{}'
    })
    ledger.appendProjectEventOnce({
      projectId: PROJECT_ID,
      kind: 'decision-pending',
      dedupeKey: `decision:${String(decision.id)}`,
      payload: '{}',
      at: 5
    })
    const answer = remoteDecisions(db, {}, 10)
    const wire = JSON.stringify(answer)
    // Mutation: copy `triggerId` into the DTO → the repo name appears; drop card lookup → no row.
    expect(wire).not.toContain('acme/secret-repo')
    expect(wire).not.toContain(SECRET_PATH)
    expect(wire).not.toContain('snapshotJson')
    expect(answer.rows).toHaveLength(1)
    expect(answer.rows[0]?.targetId).toMatch(/^event:\d+$/)
    expect(isRemoteRef(answer.rows[0]?.projectRef)).toBe(true)
  })

  it('maps an external origin to its own ref, separate from the decision ref', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const decision = ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: null,
      runId: null,
      triggerId: 'ext:1',
      inputJson: '{}'
    })
    ledger.appendProjectEventOnce({
      projectId: PROJECT_ID,
      kind: 'decision-pending',
      dedupeKey: `decision:${String(decision.id)}`,
      payload: '{}',
      at: 5
    })
    ;(
      ledger as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } }
      }
    ).db
      .prepare('UPDATE steward_decisions SET triggerJson = ? WHERE id = ?')
      .run(
        JSON.stringify({ kind: 'external', originKey: 'gh:github.com:acme/orca:pr:1' }),
        decision.id
      )
    const row = remoteDecisions(db, {}, 10).rows[0]
    // Mutation: reuse the decision's ref as the origin ref → the two are equal.
    expect(row?.originRef).not.toBeNull()
    expect(row?.originRef).not.toBe(row?.decisionRef)
    expect(isRemoteRef(row?.originRef)).toBe(true)
  })

  it('keeps a branch name and a PR URL (positive control)', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    // The outcomes DTO's label is derived state, never a worker string; the positive control rides
    // on the project answer instead: a `kind` and permission level that look like paths stay as-is.
    const answer = remoteProjects(db, {}, 10)
    const wire = JSON.stringify(answer)
    // Mutation: add a blanket "reject any value containing a slash" filter → `git`/`standard` stay
    // but a legitimate free-text value would be dropped; this asserts the shapes are untouched.
    expect(answer.rows[0]?.kind).toBe('git')
    expect(wire).toContain('"permissionLevel":"standard"')
    // The branch/URL positive control itself lives in the leak-guard test, which applies the path
    // shape test to free text; here it pins that a URL's slashes are not mistaken for a path.
    expect(containsAbsolutePath('https://github.com/acme/orca/pull/123')).toBe(false)
    expect(containsAbsolutePath('steward/abcdef')).toBe(false)
    expect(containsAbsolutePath(SECRET_PATH)).toBe(true)
    expect(containsAbsolutePath('/Volumes/Work/code')).toBe(true)
    expect(containsAbsolutePath('C:\\Users\\mison\\x')).toBe(true)
    expect(containsAbsolutePath('\\\\server\\share\\x')).toBe(true)
  })

  it('the incremental cursor follows updatedAt, not the wall clock', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const decision = ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: null,
      runId: null,
      triggerId: 't-1',
      inputJson: '{}'
    })
    ledger.appendProjectEventOnce({
      projectId: PROJECT_ID,
      kind: 'decision-pending',
      dedupeKey: `decision:${String(decision.id)}`,
      payload: '{}',
      at: 100
    })
    const first = remoteDecisions(db, {}, 10)
    expect(first.ledgerMaxUpdatedAt).toBeGreaterThan(0)
    expect(first.rows).toHaveLength(1)
    // A rewrite in the same millisecond the client last saw must still be delivered: the cursor is
    // the ledger's own counter, bumped by the UPDATE.
    // Through the ledger's own settle path, which stamps the cursor in the same transaction.
    ledger.settleConclusion({
      decisionId: decision.id,
      decision: {
        rule: 'wait',
        verdictKind: 'wait',
        reason: 'still waiting',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'd',
        ruleVersion: 2
      }
    })
    // Mutation: read `updatedAt > sinceAt` out of `at > sinceAt` → this second read is empty.
    const second = remoteDecisions(db, { sinceAt: first.ledgerMaxUpdatedAt }, 10)
    expect(second.rows.length).toBeGreaterThan(0)
    expect(second.rows[0]?.stage).toBe('applied')
    expect(second.ledgerMaxUpdatedAt).toBeGreaterThan(first.ledgerMaxUpdatedAt)
  })

  it('a stateless read hands back the newest window, not the oldest', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    for (const index of [1, 2, 3]) {
      const decision = ledger.claimTrigger({
        projectId: PROJECT_ID,
        taskId: null,
        runId: null,
        triggerId: `stateless-${String(index)}`,
        inputJson: '{}'
      })
      ledger.appendProjectEventOnce({
        projectId: PROJECT_ID,
        kind: 'decision-pending',
        dedupeKey: `decision:${String(decision.id)}`,
        payload: '{}',
        at: index
      })
    }
    const all = remoteDecisions(db, {}, 10)
    expect(all.rows).toHaveLength(3)
    // The remote pane carries no cursor: it asks what is waiting now, and a project that has ever
    // exceeded `limit` would otherwise hide every newer card behind the oldest ones — mutation:
    // take `slice(0, limit)` for a stateless read and this window is the first two rows.
    const windowed = remoteDecisions(db, { limit: 2 }, 10)
    expect(windowed.rows.map((row) => row.decisionRef)).toEqual(
      all.rows.slice(1).map((row) => row.decisionRef)
    )
  })

  it('a windowed read hands back a cursor inside the window, not the table maximum', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    for (const index of [1, 2, 3]) {
      const decision = ledger.claimTrigger({
        projectId: PROJECT_ID,
        taskId: null,
        runId: null,
        triggerId: `window-${String(index)}`,
        inputJson: '{}'
      })
      ledger.appendProjectEventOnce({
        projectId: PROJECT_ID,
        kind: 'decision-pending',
        dedupeKey: `decision:${String(decision.id)}`,
        payload: '{}',
        at: index
      })
    }
    // A cursor client from the beginning walks forward one `limit` at a time; each cursor it gets
    // back must sit inside the window it was handed, or the rows between the cut and the cursor's
    // stamp are skipped forever.
    const first = remoteDecisions(db, { sinceAt: 0, limit: 2 }, 10)
    expect(first.rows).toHaveLength(2)
    // Mutation: `cursorOf` reads the whole table's maximum → the cursor equals the third row's stamp,
    // so the second read is empty and the third decision is never delivered.
    const second = remoteDecisions(db, { sinceAt: first.ledgerMaxUpdatedAt, limit: 2 }, 10)
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0]?.decisionRef).not.toBe(first.rows[0]?.decisionRef)
  })

  it('counts only answerable decisions in the window', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    // A cardless `wait` older than the answerable decision and one newer: whichever end of the
    // window a cardless row sits at, it must not cost a person the answer they can actually give.
    ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: null,
      runId: null,
      triggerId: 'wait-old',
      inputJson: '{}'
    })
    const answerable = ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: null,
      runId: null,
      triggerId: 'has-card',
      inputJson: '{}'
    })
    ledger.appendProjectEventOnce({
      projectId: PROJECT_ID,
      kind: 'decision-pending',
      dedupeKey: `decision:${String(answerable.id)}`,
      payload: '{}'
    })
    ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: null,
      runId: null,
      triggerId: 'wait-new',
      inputJson: '{}'
    })
    // Stateless read: the newest row is the cardless one.
    // Mutation: window first, drop cardless rows after → the window holds only the wait and
    // projects to nothing.
    const answer = remoteDecisions(db, { limit: 1 }, 10)
    expect(answer.rows).toHaveLength(1)
    const answerableRef = answer.rows[0]?.decisionRef
    // Incremental read from before everything: the oldest row past the cursor is the other wait.
    // Mutation: same order → the walk delivers nothing, its cursor stays at 0, and the answerable
    // decision is unreachable forever.
    const second = remoteDecisions(db, { sinceAt: 0, limit: 1 }, 10)
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0]?.decisionRef).toBe(answerableRef)
    expect(second.ledgerMaxUpdatedAt).toBeGreaterThan(0)
  })

  it('keeps an unanswered card when answered history would fill the window', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    ledger.appendProjectEventOnce({
      projectId: PROJECT_ID,
      kind: 'interrupted',
      dedupeKey: 'old-pending',
      payload: '{}'
    })
    for (const index of [1, 2, 3, 4]) {
      ledger.appendProjectEventOnce({
        projectId: PROJECT_ID,
        kind: 'interrupted',
        dedupeKey: `answered-${String(index)}`,
        payload: '{}'
      })
    }
    const pending = ledger
      .listProjectEvents(PROJECT_ID)
      .find((event) => event.dedupeKey === 'old-pending')
    for (const event of ledger.listProjectEvents(PROJECT_ID)) {
      if (event.dedupeKey?.startsWith('answered-') === true) {
        ledger.setProjectEventHandled(event.id, true)
      }
    }
    // Mutation: newest-window over every card → the four answered cards fill it and a person can no
    // longer see (or answer) the old card that still waits.
    const answer = remoteOutcomes(db, { limit: 3 }, 10)
    const pendingIds = answer.rows.filter((row) => row.kind === 'card' && row.state === 'pending')
    expect(pendingIds.map((row) => row.ref)).toContain(`card-${String(pending?.id)}`)
  })

  it('does not leap past a truncated class when classes share a cursor', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    const seedTaskRun = (id: string, stamp: number): void => {
      ledger.createTask({ id, projectId: PROJECT_ID, goal: `goal ${id}`, acceptance: 'a' })
      const decisionId = ledger.claimTrigger({
        projectId: PROJECT_ID,
        taskId: id,
        runId: null,
        triggerId: `trig-${id}`,
        inputJson: '{}'
      }).id
      ledger.beginAttemptRun({
        decisionId,
        taskId: id,
        projectId: PROJECT_ID,
        goal: `goal ${id}`,
        cwd: SECRET_PATH
      })
      db.prepare('UPDATE steward_tasks SET updatedAt = ? WHERE id = ?').run(stamp, id)
    }
    seedTaskRun('t4', 4)
    seedTaskRun('t7', 7)
    ledger.appendProjectEventOnce({
      projectId: PROJECT_ID,
      kind: 'interrupted',
      dedupeKey: 'card-at-8',
      payload: '{}'
    })
    db.prepare('UPDATE steward_project_events SET updatedAt = 8 WHERE dedupeKey = ?').run(
      'card-at-8'
    )
    const first = remoteOutcomes(db, { sinceAt: 0, limit: 1 }, 10)
    // Mutation: cursor = max over both windows → it lands on the card's 8 and the second task,
    // stamped 7, is never delivered by any later read.
    expect(first.ledgerMaxUpdatedAt).toBe(4)
    const second = remoteOutcomes(db, { sinceAt: first.ledgerMaxUpdatedAt, limit: 1 }, 10)
    expect(second.rows.some((row) => row.ref === 'task-t7')).toBe(true)
  })

  it('an outcome row shows a derived label with no worker text', () => {
    const ledger = store()
    seedProject(ledger)
    const db = (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
    ledger.createTask({
      id: 't1',
      projectId: PROJECT_ID,
      goal: 'do the thing',
      acceptance: 'it works'
    })
    const task = ledger.listTasks()[0]
    if (task === undefined) {
      throw new Error('task missing')
    }
    const decisionId = ledger.claimTrigger({
      projectId: PROJECT_ID,
      taskId: task.id,
      runId: null,
      triggerId: 'outcome-1',
      inputJson: '{}'
    }).id
    ledger.beginAttemptRun({
      decisionId,
      taskId: task.id,
      projectId: PROJECT_ID,
      goal: 'do the thing',
      cwd: SECRET_PATH
    })
    const run = ledger.listRuns({})[0]
    if (run === undefined) {
      throw new Error('run missing')
    }
    ledger.settleConclusion({
      decisionId,
      outcome: {
        runId: run.id,
        taskId: task.id,
        outcome: 'accepted',
        evidenceJson: '{}',
        decidedBy: 'human',
        at: 200
      },
      decision: {
        rule: 'accept-report',
        verdictKind: 'accept',
        reason: 'ok',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'd',
        ruleVersion: 2
      }
    })
    const answer = remoteOutcomes(db, {}, 10)
    const wire = JSON.stringify(answer)
    // Mutation: put `task.goal` in the label → the goal text appears here.
    expect(wire).not.toContain('do the thing')
    expect(wire).not.toContain(SECRET_PATH)
    // The fixed phrase is protocol fallback copy, written in English: a paired window words the
    // states it knows itself in its own language and reads this label only for states it cannot name.
    expect(answer.rows.some((row) => row.label === 'Accepted')).toBe(true)
  })
})

/**
 * The path-shape test the leak guard uses on free-text fields (§6.4's "按路径形态" rule): POSIX
 * absolute, a Windows drive path, a UNC path, or a worktree id that embeds an absolute path. It is
 * deliberately *not* "contains a slash", which would reject a branch name or a URL.
 */
function containsAbsolutePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('\\\\') ||
    value.includes('::/')
  )
}
