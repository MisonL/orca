/**
 * Dev-only previews of the remote steward pane (M4 §6.4, `pnpm dev:fixtures`): the summary a desktop
 * sees for another machine's steward, its pending cards with their answers, and the §8.2 pause line.
 */
import { defineFixture } from '../../component-fixtures/component-fixture'
import { StewardRemotePane } from './StewardRemotePane'

const MINUTE = 60_000
const NOW = Date.now()

const SUMMARY = {
  ledgerMaxUpdatedAt: NOW - MINUTE,
  projects: 2,
  openRuns: 1,
  pendingDecisions: 1,
  pendingCards: 2,
  unpricedEndedRuns: 1,
  // Paused until six hours from now: the header offers the resume control.
  globalPausedUntil: NOW + 6 * 60 * MINUTE,
  budgetBasis: 'session'
}

const PROJECTS = {
  ledgerMaxUpdatedAt: NOW - MINUTE,
  rows: [
    {
      projectRef: 'project-1',
      displayName: 'atlas',
      kind: 'git',
      permissionLevel: 'standard',
      autoPaused: false,
      createdAt: NOW - 7 * 24 * 60 * MINUTE
    },
    {
      projectRef: 'project-2',
      displayName: 'scheduler',
      kind: 'git',
      permissionLevel: 'full',
      autoPaused: true,
      createdAt: NOW - 3 * 24 * 60 * MINUTE
    }
  ]
}

const DECISIONS = {
  rows: [
    {
      decisionRef: 'dec-1',
      projectRef: 'project-1',
      targetId: 'event:41',
      stage: 'pending',
      rule: 'dispatch-task',
      verdictKind: 'escalate',
      reason: 'the project is held for approval',
      originRef: null,
      at: NOW - 8 * MINUTE
    },
    {
      decisionRef: 'dec-2',
      projectRef: 'project-2',
      targetId: 'event:44',
      stage: 'applied',
      rule: 'stall-watchdog',
      verdictKind: 'escalate',
      reason: 'no progress for two hours',
      originRef: null,
      at: NOW - 50 * MINUTE
    }
  ]
}

const OUTCOMES = {
  rows: [
    {
      ref: 'event:41',
      projectRef: 'project-1',
      kind: 'card',
      state: 'pending',
      label: 'Needs your call',
      at: NOW - 8 * MINUTE,
      cardKind: 'decision-pending',
      targetId: 'event:41',
      hasRun: true
    },
    {
      ref: 'event:42',
      projectRef: 'project-1',
      kind: 'card',
      state: 'pending',
      label: 'Evidence passed, ready for you',
      at: NOW - 20 * MINUTE,
      cardKind: 'evidence-passed',
      targetId: 'event:42',
      hasRun: true
    },
    {
      ref: 'run-1',
      projectRef: 'project-2',
      kind: 'run',
      state: 'running',
      label: 'Running since 09:12',
      at: NOW - 30 * MINUTE
    }
  ]
}

export const remotePane = defineFixture({
  width: 900,
  setup: () => {
    Object.assign(window.api, {
      steward: {
        remoteRead: async (args: { method: string }) => {
          const result =
            args.method === 'steward.read.summary'
              ? SUMMARY
              : args.method === 'steward.read.projects'
                ? PROJECTS
                : args.method === 'steward.read.decisions'
                  ? DECISIONS
                  : OUTCOMES
          return { reachable: true, result }
        },
        remoteAnswer: async () => ({ ok: true }),
        remoteControl: async () => ({ ok: true })
      }
    })
  },
  render: () => <StewardRemotePane environmentId="env-1" environmentName="Studio Mac" />
})
