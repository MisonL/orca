import type {
  StewardEvent,
  StewardProjectEvent,
  StewardRunSummary
} from '../../main/steward/ledger/types'

/**
 * The run fields the CLI always prints. What the launch actually said stays out on purpose: a launch
 * that injects the prompt through argv records "command + the whole first prompt" as `launchCommand`,
 * and `--append-system-prompt` lands there verbatim too, so printing it by default would leak the
 * very text a person typed. `--include-payload` is the explicit opt-in for that raw record.
 */
export type StewardRunView = {
  id: string
  state: StewardRunSummary['state']
  projectId: string
  taskId: string
  ptyId: string
  updatedAt: number
  worktreeId: string
  cwd: string
  environmentId: string
  /**
   * §5 / R17: whether a person has answered the decision this run stopped on — the same projection
   * the IPC view returns (`handledAt !== null`), so the view's pending count can be recomputed here.
   */
  handled: boolean
  launchCommand?: string
  agentCommand?: string
  agentArgs?: string
  agentEnv?: Record<string, string>
  providerSessionId: string | null
  startedAt: number
  endedAt: number | null
}

/** An event as printed by default: what happened and when, plus how much payload sits behind it. */
export type StewardEventView = {
  id: number
  kind: StewardEvent['kind']
  at: number
  payloadBytes: number
  payload?: string
}

/**
 * A project's own event as `list` prints it: the fields a pending count needs (`kind`, `handled`)
 * plus its identity and time. `payload` stays opt-in like every other recorded text.
 */
export type StewardProjectEventSummaryView = {
  id: number
  projectId: string
  kind: StewardProjectEvent['kind']
  at: number
  payloadBytes: number
  handled: boolean
  payload?: string
}

export function toRunView(run: StewardRunSummary, includePayload: boolean): StewardRunView {
  const view: StewardRunView = {
    id: run.id,
    state: run.state,
    projectId: run.projectId,
    taskId: run.taskId,
    ptyId: run.ptyId,
    updatedAt: run.updatedAt,
    worktreeId: run.worktreeId,
    cwd: run.cwd,
    environmentId: run.environmentId,
    handled: run.handled,
    providerSessionId: run.providerSessionId,
    startedAt: run.startedAt,
    endedAt: run.endedAt
  }
  return includePayload
    ? {
        ...view,
        agentCommand: run.agentCommand,
        agentArgs: run.agentArgs,
        agentEnv: run.agentEnv,
        launchCommand: run.launchCommand
      }
    : view
}

export function toProjectEventView(
  event: StewardProjectEvent,
  includePayload: boolean
): StewardProjectEventSummaryView {
  const view: StewardProjectEventSummaryView = {
    id: event.id,
    projectId: event.projectId,
    kind: event.kind,
    at: event.at,
    payloadBytes: Buffer.byteLength(event.payload, 'utf8'),
    handled: event.handled
  }
  return includePayload ? { ...view, payload: event.payload } : view
}

export function toEventView(event: StewardEvent, includePayload: boolean): StewardEventView {
  const view: StewardEventView = {
    id: event.id,
    kind: event.kind,
    at: event.at,
    payloadBytes: Buffer.byteLength(event.payload, 'utf8')
  }
  return includePayload ? { ...view, payload: event.payload } : view
}

/** `handled` is printed only when true, so a script can grep the line for the marker. */
function handledWord(handled: boolean): string[] {
  return handled ? ['handled'] : []
}

export function formatRunLine(run: StewardRunSummary, includePayload: boolean): string {
  const line = [
    run.id,
    run.state,
    `task ${run.taskId || '-'}`,
    `project ${run.projectId || '-'}`,
    `pty ${run.ptyId || '-'}`,
    `updated ${formatTimestamp(run.updatedAt)}`,
    ...handledWord(run.handled)
  ]
  return (includePayload ? [...line, `launch ${run.launchCommand}`] : line).join('  ')
}

/** A project event on the human listing: what it was, which project, and whether a person answered. */
export function formatProjectEventLine(
  event: StewardProjectEvent,
  includePayload: boolean
): string {
  const line = [
    formatTimestamp(event.at),
    event.kind,
    `project ${event.projectId}`,
    `(${Buffer.byteLength(event.payload, 'utf8')} bytes)`,
    ...handledWord(event.handled)
  ]
  return (includePayload ? [...line, event.payload] : line).join('  ')
}

export function formatRun(
  run: StewardRunSummary,
  events: readonly StewardEvent[],
  ledgerPath: string,
  includePayload: boolean
): string {
  return [
    formatRunLine(run, includePayload),
    `  worktree ${run.worktreeId || '-'}`,
    `  cwd ${run.cwd}`,
    ...(includePayload ? formatLaunchDetail(run) : []),
    ...formatEvents(events, includePayload),
    `ledger: ${ledgerPath}`
  ].join('\n')
}

function formatLaunchDetail(run: StewardRunSummary): string[] {
  return [
    `  command ${run.agentCommand || '-'}`,
    `  args ${run.agentArgs || '-'}`,
    `  env ${formatEnv(run.agentEnv)}`
  ]
}

function formatEnv(env: Record<string, string>): string {
  const entries = Object.entries(env)
  return entries.length === 0 ? '-' : entries.map(([key, value]) => `${key}=${value}`).join(', ')
}

function formatEvents(events: readonly StewardEvent[], includePayload: boolean): string[] {
  if (events.length === 0) {
    return ['  events: none recorded']
  }
  return [
    `  events: ${events.length} most recent, oldest first`,
    ...events.map((event) => {
      const head = `  ${formatTimestamp(event.at)}  ${event.kind}`
      return includePayload
        ? `${head}  ${event.payload}`
        : `${head}  (${Buffer.byteLength(event.payload, 'utf8')} bytes)`
    })
  ]
}

export function formatTimestamp(at: number): string {
  if (!Number.isFinite(at) || at <= 0) {
    return 'unknown'
  }
  const stamp = new Date(at)
  // `toISOString` throws past the representable range, and a ledger row is external input: one
  // unparseable instant must not take a whole listing down with it.
  return Number.isNaN(stamp.getTime()) ? 'unknown' : stamp.toISOString()
}
