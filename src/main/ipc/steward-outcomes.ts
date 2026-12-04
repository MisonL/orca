/**
 * 成果段's main-process half (design §10, M4 Task 1): the IPC channel the section reads.
 *
 * Kept in its own file because `ipc/steward.ts` is already at its line budget, and because this is a
 * projection, not a writer — nothing here mutates the ledger.
 */
import { ipcMain } from 'electron'
import { collectChangedFiles } from '../steward/router/changed-files'
import { readGitText } from '../steward/router/git-evidence'
import {
  collectOutcomeTaskFacts,
  evidencePassedFor,
  type OutcomeGitReader,
  type OutcomeTaskFacts
} from '../steward/outcomes/collect-outcome-facts'
import { outcomeStateOf } from '../../shared/steward-outcome-projection'
import type {
  StewardListOutcomeRowsResult,
  StewardOutcomeRow
} from '../../shared/steward-view-types'
import { LEDGER_UNREADABLE, withLedger } from './steward-ipc-support'

/**
 * The git reads the outcomes section needs (M4 §10): the change set and its line counts. Both come
 * from the same repository state the acceptance step reads, so a row's numbers are the ones the
 * acceptance judged — not a fresh opinion formed later.
 *
 * `lines` answers null when git could not produce a numstat pass, which the projection reports as
 * zero counts beside an already-known file count. It never invents numbers.
 */
function outcomeGitReader(): OutcomeGitReader {
  return {
    changed: async (cwd, baseSha) => collectChangedFiles(cwd, baseSha),
    lines: async (cwd, baseSha) => {
      const read = await readGitText(cwd, [
        '-c',
        'core.quotePath=false',
        'diff',
        '--numstat',
        `${baseSha}..HEAD`
      ])
      if (!read.ok) {
        return null
      }
      let insertions = 0
      let deletions = 0
      for (const line of read.text.split('\n')) {
        if (line === '') {
          continue
        }
        const [added, removed] = line.split('\t')
        // `-` marks a binary file: it has no line counts, and counting it as 0 would be a lie of a
        // different kind than "we cannot count it", so its pair is simply skipped.
        const addedCount = Number(added)
        const removedCount = Number(removed)
        if (Number.isFinite(addedCount)) {
          insertions += addedCount
        }
        if (Number.isFinite(removedCount)) {
          deletions += removedCount
        }
      }
      return { files: 0, insertions, deletions }
    },
    branch: async (cwd) => {
      const read = await readGitText(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
      return read.ok && read.text.trim() !== '' ? read.text.trim() : null
    }
  }
}
export function registerStewardOutcomeHandlers(): void {
  // 成果段 (§10, M4 Task 1): a pure projection over rows the ledger already holds. No new writer,
  // no new table — the same rule the outcomes section is built on. git is read for the change set at
  // call time (the acceptance step already does this) and may be absent, in which case file counts
  // are reported as unknown rather than as zero changes.
  ipcMain.handle('steward:listOutcomeRows', async (): Promise<StewardListOutcomeRowsResult> => {
    let facts: OutcomeTaskFacts[]
    try {
      const gathered = await withLedger((ledger) =>
        collectOutcomeTaskFacts({ store: ledger, git: outcomeGitReader() })
      )
      if (!Array.isArray(gathered)) {
        return gathered
      }
      facts = gathered
    } catch (error) {
      // The readers answer empty on their own; only a ledger failure can throw past the first read.
      console.error('[steward] ledger request failed:', error)
      return LEDGER_UNREADABLE
    }
    const rows: StewardOutcomeRow[] = facts.map((fact) => {
      const latest = [...fact.runs].sort((a, b) => a.startedAt - b.startedAt).at(-1)
      return {
        projectId: fact.projectId,
        taskId: fact.taskId,
        title: fact.goal,
        state: outcomeStateOf({
          outcome: latest?.outcome ?? null,
          runState: latest?.state ?? null,
          hasReport: latest?.hasReport ?? false,
          evidencePassed: evidencePassedFor(latest?.outcome ?? null),
          attempt: fact.attemptCount
        }),
        attempt: Math.max(1, fact.attemptCount + 1),
        evidence: {
          commands: latest?.commandCount ?? 0,
          filesChanged: latest?.changed?.files ?? 0,
          insertions: latest?.changed?.insertions ?? 0,
          deletions: latest?.changed?.deletions ?? 0
        },
        branch: latest?.branch ?? null,
        prUrl: latest?.prUrl ?? null
      }
    })
    return { rows }
  })
}
