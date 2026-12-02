/**
 * The router's two clock-driven trigger sources, installed together (M4 §5.4 and §5.2): schedules on
 * the minute, GitHub on its own pacing inside the same timer. Both hand their events to the same
 * runner, so a schedule and an external event can never be judged at once, and both read the same
 * capability set (C-M4-21) — a missing guarantee records the event and refuses it, never dispatches.
 *
 * They are one unit because they share those two arguments and their teardown: a wiring that started
 * one and failed to start the other would leave half a trigger engine behind for an interval nobody
 * stops. The returned function stops whichever ones were installed.
 */
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { GithubPollHost } from '../triggers/github-adapter'
import { startGithubScan } from '../triggers/github-adapter'
import { startScheduleScan } from '../triggers/schedule-adapter'
import { thisBuildPrerequisites } from '../triggers/build-capabilities'

export type TriggerScanInput = {
  store: LedgerStore
  /** The runner's submission, already serialized there; this module only keeps rejections logged. */
  submit: (trigger: RouterTrigger) => Promise<unknown>
  /** Whether the machine is really awake (§8.1 ruling); a dark wake starts nothing either way. */
  settled: () => boolean
  /** The host's GitHub poll (§5.2); absent means this host does not poll GitHub at all. */
  github?: GithubPollHost
  /** M4 §5.3 7H: a fired schedule's IM notice, when the host runs IM. */
  notifyScheduleFired?: (input: {
    projectId: string
    externalId: string
    text: string
    at: number
  }) => Promise<void> | void
}

export function startTriggerScans(input: TriggerScanInput): () => void {
  // A rejected judgement must not escape into the interval; the runner already serializes, and the
  // next period is the retry.
  const submit =
    (source: string) =>
    (trigger: RouterTrigger): void => {
      void input.submit(trigger).catch((error: unknown) => {
        console.error(`[steward] ${source} trigger submission failed:`, error)
      })
    }
  const stops: (() => void)[] = [
    startScheduleScan({
      store: input.store,
      capabilities: thisBuildPrerequisites,
      // A person's due time is fired only when the machine is really awake (M4 §8.1 ruling): a dark
      // wake lasts seconds, and a run started inside one is frozen again before its first token.
      settled: input.settled,
      submit: submit('schedule'),
      now: Date.now,
      ...(input.notifyScheduleFired === undefined ? {} : { notifyFired: input.notifyScheduleFired })
    })
  ]
  // The GitHub poll (M4 §5.2), only when the host passed one. Its gate and its awake gate are the
  // schedule's; its budget entry is the host's PR-refresh budget, so the poll never spends a call
  // the app's own PR traffic was told to wait for.
  if (input.github !== undefined) {
    const github = input.github
    stops.push(
      startGithubScan({
        store: input.store,
        settings: github.settings,
        runGh: github.runGh,
        capabilities: thisBuildPrerequisites,
        settled: input.settled,
        ...(github.budgetDelayMs === undefined ? {} : { budgetDelayMs: github.budgetDelayMs }),
        ...(github.notePollStart === undefined ? {} : { notePollStart: github.notePollStart }),
        submit: submit('github'),
        now: Date.now
      })
    )
  }
  return () => {
    for (const stop of stops.toReversed()) {
      stop()
    }
  }
}
