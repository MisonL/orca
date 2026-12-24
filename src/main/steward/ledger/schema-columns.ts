/**
 * The columns this build's tables must have, table by table.
 *
 * Split out of `schema.ts` to stay inside the file's line budget. Every list is written out in full:
 * a table's expected columns are the contract a stamped ledger is checked against, and deriving
 * them from the DDL would let a missing column hide behind the same mistake on both sides.
 */
import type { LEDGER_TABLES } from './schema'

export const LEDGER_TABLE_COLUMNS: Readonly<
  Record<(typeof LEDGER_TABLES)[number], readonly string[]>
> = {
  steward_projects: [
    'id',
    'worktreeId',
    'kind',
    'permissionLevel',
    'createdAt',
    'autoPausedUntil',
    'autoPausedReason',
    'updatedAt'
  ],
  steward_tasks: [
    'id',
    'projectId',
    'goal',
    'acceptance',
    'state',
    'createdAt',
    'parentTaskId',
    'handledAt',
    'attemptCount',
    'acceptanceJson',
    'source',
    'updatedAt'
  ],
  steward_look_state: [
    'projectId',
    'lastLookAt',
    'failureStreak',
    'pausedAt',
    'pausedReason',
    'lastClassifiedRunId',
    'updatedAt'
  ],
  steward_suggestions: [
    'id',
    'projectId',
    'runId',
    'key',
    'title',
    'why',
    'ask',
    'link',
    'status',
    'createdAt',
    'resolvedAt',
    'updatedAt',
    'resolutionNote'
  ],
  steward_runs: [
    'id',
    'taskId',
    'agent',
    'agent_command',
    'providerSessionId',
    'launchCommand',
    'cwd',
    'environmentId',
    'agent_args',
    'agent_env',
    'state',
    'startedAt',
    'endedAt',
    'pty_id',
    'worktree_id',
    'handledAt',
    'attemptOf',
    'baseSha',
    'updatedAt'
  ],
  steward_events: ['id', 'runId', 'kind', 'payload', 'at'],
  steward_project_events: [
    'id',
    'projectId',
    'kind',
    'payload',
    'at',
    'handledAt',
    'runId',
    'taskId',
    'dedupeKey',
    'updatedAt'
  ],
  steward_decisions: [
    'id',
    'projectId',
    'taskId',
    'runId',
    'triggerId',
    'stage',
    'ruleVersion',
    'snapshotJson',
    'snapshotDigest',
    'at',
    'rule',
    'verdictKind',
    'reason',
    'inputJson',
    'producedJson',
    'triggerJson',
    'draftJson',
    'draftDigest',
    'updatedAt'
  ],
  steward_router_overrides: ['id', 'projectId', 'rule', 'taskId', 'createdAt'],
  steward_run_outcomes: ['runId', 'taskId', 'outcome', 'evidenceJson', 'decidedBy', 'at'],
  steward_origin_claims: ['projectId', 'originKey', 'decisionId', 'at'],
  steward_triggers: [
    'id',
    'projectId',
    'source',
    'externalId',
    'originKey',
    'summary',
    'state',
    'skipReason',
    'at'
  ],
  steward_im_replies: [
    'externalId',
    'projectId',
    'source',
    'targetJson',
    'createdAt',
    'expiresAt',
    'consumedAt'
  ],
  steward_control_audit: ['id', 'what', 'why', 'who', 'at'],
  steward_schedule_occurrences: ['id', 'scheduleId', 'projectId', 'at', 'state'],
  steward_schedules: [
    'id',
    'projectId',
    'rrule',
    'text',
    'parserVersion',
    'enabled',
    'nextAt',
    'materializedUntil',
    'semanticsPinned',
    'createdAt'
  ],
  steward_lease: ['id', 'holder', 'pid', 'fencing', 'heartbeatAt'],
  steward_run_costs: [
    'runId',
    'provider',
    'inputTokens',
    'outputTokens',
    'estimatedUsd',
    'source',
    'at'
  ],
  steward_budget_reservations: [
    'id',
    'projectId',
    'runId',
    'scope',
    'dayKey',
    'estimatedUsd',
    'at',
    'heartbeatAt',
    'settledAt'
  ],
  steward_remote_refs: ['refType', 'refKey', 'ref', 'at'],
  steward_control_state: ['key', 'value', 'at'],
  steward_cursor: ['name', 'value']
}
