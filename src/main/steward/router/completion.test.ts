import { describe, expect, it } from 'vitest'
import type {
  AcceptanceConclusion,
  CommandEvent,
  WorkerReport
} from '../../../shared/steward-m3-types'
import type { RunEvidence } from './evidence'
import { assessReport, DEFAULT_DOC_ONLY, validateAcceptance } from './completion'

// The completion judge (design §2.3): two pure functions over one run's evidence. No IO, no clock,
// no ledger — every fact is an input, so the same evidence must always answer the same verdict. The
// cases are the design's eight counterexamples (§8-2) plus the two ways a run may still count.

const good: WorkerReport = {
  summary: 'done',
  commands: [{ command: 'pnpm test', exitCode: 0 }],
  risks: ''
}

/** Evidence for a clean run; `over` is only what a case wants to break. */
const ev = (over: Partial<RunEvidence> = {}): RunEvidence => ({
  commandEvents: [{ id: 'c1', command: 'pnpm test', exitCode: 0 }],
  report: good,
  changedFiles: ['src/a.ts'],
  changedFilesUnreadable: false,
  readonly: false,
  readonlyUnreadable: false,
  reportUnreadable: false,
  baseSha: 'b',
  resultSha: 'r',
  bypassDetected: false,
  ...over
})

const commands = (...pairs: [string, number][]): CommandEvent[] =>
  pairs.map(([command, exitCode], index) => ({ id: `c${index + 1}`, command, exitCode }))

describe('assessReport', () => {
  it('accepts a report whose commands all match recorded command events', () => {
    expect(assessReport(good, ev())).toMatchObject({ acceptable: true, reasons: [] })
  })

  it('rejects a missing report', () => {
    expect(assessReport(null, ev()).acceptable).toBe(false)
  })

  it('rejects a report with no commands', () => {
    expect(assessReport({ ...good, commands: [] }, ev()).acceptable).toBe(false)
  })

  it('rejects a command that never produced a command event', () => {
    expect(
      assessReport({ ...good, commands: [{ command: 'pnpm build', exitCode: 0 }] }, ev())
    ).toMatchObject({ acceptable: false })
    expect(
      assessReport(
        { ...good, commands: [{ command: 'pnpm build', exitCode: 0 }] },
        ev()
      ).reasons.join(' ')
    ).toContain('command 1 `pnpm build` has no recorded command event')
  })

  it('rejects a report whose exit code disagrees with the event', () => {
    expect(
      assessReport({ ...good, commands: [{ command: 'pnpm test', exitCode: 1 }] }, ev())
    ).toMatchObject({ acceptable: false })
    expect(
      assessReport(
        { ...good, commands: [{ command: 'pnpm test', exitCode: 1 }] },
        ev()
      ).reasons.join(' ')
    ).toContain('command 1 `pnpm test` reports exit code 1')
  })

  it('rejects a run with no command event at all', () => {
    expect(assessReport(good, ev({ commandEvents: [] })).acceptable).toBe(false)
  })

  it('rejects a last command that failed even when the others passed', () => {
    const e = ev({
      commandEvents: commands(['pnpm test', 0], ['pnpm build', 2])
    })
    expect(
      assessReport(
        {
          ...good,
          commands: [
            { command: 'pnpm test', exitCode: 0 },
            { command: 'pnpm build', exitCode: 2 }
          ]
        },
        e
      ).acceptable
    ).toBe(false)
  })

  it('accepts an earlier failure once the last command succeeded', () => {
    // §2.3 asks only that the last command exited 0: a worker that failed once and then fixed the
    // cause is a normal run, and the criteria are the independent session's business.
    const e = ev({ commandEvents: commands(['pnpm build', 1], ['pnpm test', 0]) })
    const report: WorkerReport = {
      ...good,
      commands: [
        { command: 'pnpm build', exitCode: 1 },
        { command: 'pnpm test', exitCode: 0 }
      ]
    }
    expect(assessReport(report, e)).toMatchObject({ acceptable: true, reasons: [] })
  })

  it('matches a recorded command through quoting and spacing, not by exact text', () => {
    // The ledger stores the shell-quoted line; the report quotes the raw text (§2.3).
    const e = ev({
      commandEvents: [{ id: 'c1', command: `node -e 'process.exit(0)'`, exitCode: 0 }]
    })
    const report: WorkerReport = {
      ...good,
      commands: [{ command: 'node  -e "process.exit(0)"', exitCode: 0 }]
    }
    expect(assessReport(report, e).acceptable).toBe(true)
  })

  it('rejects a non-readonly run whose only change is documentation', () => {
    expect(assessReport(good, ev({ changedFiles: ['README.md', 'docs/x.md'] })).acceptable).toBe(
      false
    )
  })

  it('rejects a docs-only change set of each documented shape', () => {
    // The list is the design's (README, docs/, .md/.txt/.rst), read by path alone.
    for (const changedFiles of [['README'], ['docs/notes.ts'], ['NOTES.txt'], ['a/b.rst']]) {
      expect(assessReport(good, ev({ changedFiles })).acceptable).toBe(false)
    }
  })

  it('accepts a change set that is not all documentation', () => {
    expect(
      assessReport(good, ev({ changedFiles: ['README.md', 'docs/x.md', 'src/a.ts'] })).acceptable
    ).toBe(true)
    // `src/docs/` is not the documented root `docs/`, and `.ts` is not a document extension.
    expect(assessReport(good, ev({ changedFiles: ['src/docs/notes.ts'] })).acceptable).toBe(true)
  })

  it('rejects a non-readonly run that changed nothing', () => {
    // Design §8-2 ①: a run that left the tree exactly as it found it cannot be its own evidence.
    const assessed = assessReport(good, ev({ changedFiles: [], readonly: false }))
    expect(assessed.acceptable).toBe(false)
    expect(assessed.reasons.join(' ')).toContain('changed nothing')
  })

  it('accepts a readonly run with no changes but a clean command chain', () => {
    expect(assessReport(good, ev({ changedFiles: [], readonly: true })).acceptable).toBe(true)
  })

  it('accepts a readonly run whatever its change set holds', () => {
    // A read-only task is never judged on its changes, so a docs-only — or unreadable — set is fine.
    expect(assessReport(good, ev({ changedFiles: ['README.md'], readonly: true })).acceptable).toBe(
      true
    )
    expect(
      assessReport(good, ev({ changedFiles: [], readonly: true, changedFilesUnreadable: true }))
        .acceptable
    ).toBe(true)
  })

  it('rejects a report that adds a command the run never executed', () => {
    // Faking work is what §8-2 guards against: every reported command must hit a real event.
    const e = ev({
      commandEvents: [
        { id: 'c1', command: 'pnpm test', exitCode: 0 },
        { id: 'c2', command: 'git status', exitCode: 0 }
      ]
    })
    const report: WorkerReport = {
      ...good,
      summary: 'done',
      commands: [
        { command: 'pnpm test', exitCode: 0 },
        { command: 'git status', exitCode: 0 },
        { command: 'pnpm build', exitCode: 0 }
      ]
    }
    const assessed = assessReport(report, e)
    expect(assessed.acceptable).toBe(false)
    expect(assessed.reasons.join(' ')).toContain('command 3 `pnpm build`')
  })

  it('accepts a report whose order differs from the recorded order', () => {
    // §2.3 asks every reported command to hit an event; it never asks for the same sequence.
    const e = ev({
      commandEvents: [
        { id: 'c1', command: 'pnpm test', exitCode: 0 },
        { id: 'c2', command: 'git status', exitCode: 0 }
      ]
    })
    const report: WorkerReport = {
      ...good,
      commands: [
        { command: 'git status', exitCode: 0 },
        { command: 'pnpm test', exitCode: 0 }
      ]
    }
    expect(assessReport(report, e)).toMatchObject({ acceptable: true, reasons: [] })
  })

  it('rejects a non-readonly run whose change set could not be read', () => {
    const assessed = assessReport(good, ev({ changedFiles: [], changedFilesUnreadable: true }))
    expect(assessed.acceptable).toBe(false)
    expect(assessed.reasons.join(' ')).toContain('the change set could not be read')
  })

  it('refuses an unreadable change set even when it already holds real files', () => {
    // The dangerous shape: code files were read, then a later git read failed. The list is partial
    // and could be hiding the documentation-only reality, so it must never be judged as it stands.
    const assessed = assessReport(
      good,
      ev({ changedFiles: ['src/a.ts'], changedFilesUnreadable: true, readonly: false })
    )
    expect(assessed.acceptable).toBe(false)
    expect(assessed.reasons.join(' ')).toContain('the change set could not be read')
  })

  it('rejects a run whose read-only declaration could not be read', () => {
    // `readonly` is then the honest `false` default; asking a read-only task to show work would be
    // the wrong answer, and accepting on an unknown scope would be the dangerous one.
    const assessed = assessReport(
      good,
      ev({ changedFiles: [], readonly: false, readonlyUnreadable: true })
    )
    expect(assessed.acceptable).toBe(false)
    expect(assessed.reasons.join(' ')).toContain('read-only declaration could not be read')
  })

  it('rejects a run with no base or result SHA', () => {
    const assessed = assessReport(good, ev({ baseSha: '', resultSha: '' }))
    expect(assessed.acceptable).toBe(false)
    expect(assessed.reasons.join(' ')).toContain('no base SHA')
    expect(assessed.reasons.join(' ')).toContain('no result SHA')
  })

  it('rejects a run that bypassed verify', () => {
    expect(assessReport(good, ev({ bypassDetected: true })).acceptable).toBe(false)
  })

  it('names the report file when it exists but could not be read', () => {
    expect(assessReport(null, ev({ reportUnreadable: true })).reasons.join(' ')).toContain(
      'could not be read'
    )
  })
})

describe('DEFAULT_DOC_ONLY', () => {
  it('is the documented list: README, docs/, and .md/.txt/.rst', () => {
    const matches = (path: string): boolean => DEFAULT_DOC_ONLY.some((rule) => rule.test(path))
    expect(
      ['README.md', 'readme', 'docs/a.ts', 'doc/a.ts', 'x.md', 'x.txt', 'x.rst'].every(matches)
    ).toBe(true)
    expect(['src/a.ts', 'src/docs/a.ts', 'a.md.ts'].some(matches)).toBe(false)
  })
})

describe('validateAcceptance', () => {
  const ok: AcceptanceConclusion = {
    verdict: 'accept',
    criteria: [{ criterion: 'tests pass', met: true, evidenceRef: 'c1' }]
  }

  it('requires every declared criterion to be covered and met', () => {
    expect(validateAcceptance(ok, ['tests pass'], ev()).accepted).toBe(true)
    expect(validateAcceptance(ok, ['tests pass', 'lint clean'], ev()).accepted).toBe(false)
    expect(
      validateAcceptance(
        { ...ok, criteria: [{ criterion: 'tests pass', met: false, evidenceRef: 'c1' }] },
        ['tests pass'],
        ev()
      ).accepted
    ).toBe(false)
    expect(
      validateAcceptance(
        { ...ok, criteria: [{ criterion: 'tests pass', met: true, evidenceRef: 'nope' }] },
        ['tests pass'],
        ev()
      ).accepted
    ).toBe(false)
    expect(validateAcceptance(null, ['tests pass'], ev()).accepted).toBe(false)
  })

  it('rejects a conclusion that rejects the run', () => {
    expect(validateAcceptance({ ...ok, verdict: 'reject' }, ['tests pass'], ev()).accepted).toBe(
      false
    )
  })

  it('rejects a criterion that cites no command event', () => {
    const cited = { ...ok, criteria: [{ criterion: 'tests pass', met: true, evidenceRef: null }] }
    expect(validateAcceptance(cited, ['tests pass'], ev()).accepted).toBe(false)
  })

  it('rejects a met criterion wherever it cites another run', () => {
    // Every reported criterion is judged, not only the required ones: an acceptance that contradicts
    // itself is not an acceptance.
    const extra = {
      ...ok,
      criteria: [
        { criterion: 'tests pass', met: true, evidenceRef: 'c1' },
        { criterion: 'lint clean', met: true, evidenceRef: 'other-run-c1' }
      ]
    }
    expect(validateAcceptance(extra, ['tests pass'], ev()).accepted).toBe(false)
  })

  it('accepts when nothing was required, and says so', () => {
    const assessed = validateAcceptance(ok, [], ev())
    expect(assessed.accepted).toBe(true)
    expect(assessed.reasons).toEqual(['no criteria were required'])
  })

  it('names the criterion it could not cover or verify', () => {
    expect(validateAcceptance(ok, ['tests pass', 'lint clean'], ev()).reasons.join(' ')).toContain(
      '`lint clean`'
    )
    expect(
      validateAcceptance(
        { ...ok, criteria: [{ criterion: 'tests pass', met: true, evidenceRef: 'nope' }] },
        ['tests pass'],
        ev()
      ).reasons.join(' ')
    ).toContain('`tests pass`')
  })
})
