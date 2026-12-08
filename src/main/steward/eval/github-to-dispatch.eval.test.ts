/**
 * Eval journey: the GitHub poll becomes dispatched work, and the watch's label selection decides
 * which issues ever get that far.
 *
 * `runGithubPass` is the real poller against a `gh` double; its submit is the real router's. The
 * journey pins the seam the unit tests on either side cannot: a labelled issue ends as one dispatch,
 * and an unlabelled one ends as nothing at all (not a skipped row — selection happens before
 * recording, unlike the author allow-list).
 */
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { thisBuildPrerequisites } from '../triggers/build-capabilities'
import { runGithubPass, type GhRunner } from '../triggers/github-adapter'
import { githubOriginKey } from '../triggers/origin-keys'
import { createEvalWorld, EVAL_NOW } from './eval-world.test-support'

const ORIGIN = { host: 'github.com', repo: 'acme/app', kind: 'issue' as const, number: 12 }

/** A `gh` double: issue lists answer with `issues`, mentions stay empty, no CI watch is configured. */
function gh(issues: string): GhRunner {
  return async (args) => {
    const joined = args.join(' ')
    if (joined.startsWith('issue list') || joined.startsWith('search issues')) {
      return { stdout: issues }
    }
    throw new Error(`unexpected gh call: ${joined}`)
  }
}

describe('eval: labelled GitHub issues reach dispatch', () => {
  it('dispatches a matching issue once, through the real poller and router', async () => {
    const world = createEvalWorld()
    world.seedProject()
    const issues = JSON.stringify([
      {
        number: 12,
        title: 'flaky build',
        updatedAt: '2026-12-01T10:00:00Z',
        labels: [{ name: 'bug' }],
        author: { login: 'alice' }
      }
    ])

    const submitted: Promise<unknown>[] = []
    await runGithubPass(
      {
        store: world.store,
        settings: () => ({
          enabled: true,
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, labels: ['bug'] }]
        }),
        runGh: gh(issues),
        capabilities: thisBuildPrerequisites,
        submit: (trigger: RouterTrigger) => {
          submitted.push(world.runner.submit(trigger))
        },
        now: () => EVAL_NOW
      },
      EVAL_NOW
    )
    await Promise.allSettled(submitted)

    // The fake draftPlan owns the goal text; the journey's claim is that the selected issue became
    // exactly one dispatch and one run.
    expect(world.dispatched).toHaveLength(1)
    expect(world.dispatched[0]).toMatchObject({ projectId: 'p1' })
    expect(world.store.listRuns()).toHaveLength(1)
  })

  it('selects an unlabelled issue out before anything is recorded', async () => {
    const world = createEvalWorld()
    world.seedProject()
    const issues = JSON.stringify([
      {
        number: 12,
        title: 'flaky build',
        updatedAt: '2026-12-01T10:00:00Z',
        labels: [],
        author: { login: 'alice' }
      }
    ])

    const submitted: Promise<unknown>[] = []
    await runGithubPass(
      {
        store: world.store,
        settings: () => ({
          enabled: true,
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, labels: ['bug'] }]
        }),
        runGh: gh(issues),
        capabilities: thisBuildPrerequisites,
        submit: (trigger: RouterTrigger) => {
          submitted.push(world.runner.submit(trigger))
        },
        now: () => EVAL_NOW
      },
      EVAL_NOW
    )
    await Promise.allSettled(submitted)

    // Selection, not admission: there is no skipped row to find, because it never was an event. The
    // issue carries no labels at all — with a label rule configured, "zero labels" must not pass.
    expect(world.dispatched).toEqual([])
    expect(world.store.listTriggersByOrigin('p1', githubOriginKey(ORIGIN))).toEqual([])
  })
})
