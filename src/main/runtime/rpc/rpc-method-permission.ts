/** Declare permissions for every method; rpc-caller-scope.ts grants them per caller.
 * Workspace already runs host-user code; separate tiers allow narrower callers to refuse terminal-equivalent operations. Mobile has a method allowlist.
 * Paired runtime clients need a pairing-time desktop-control grant and never receive pairing-admin. */
export type RpcMethodPermission =
  /** Projects, worktrees, terminals, files, git, browser, orchestration and integrations; equals
   *  running commands as this host's user. */
  | 'workspace'
  /** Drives this machine's own desktop: clicks, keys and app state outside Orca. */
  | 'desktop-control'
  /** Adds, removes or switches agent and integration accounts and their credentials. */
  | 'accounts-admin'
  /** Changes Orca settings. */
  | 'settings-write'
  /** Installs, publishes or removes agent skills. */
  | 'skills-admin'
  /** Pairing offers, relay credentials and push registration for paired devices. */
  | 'pairing-admin'
  /** Updates, managed servers, SSH connections, plugins and network tunnels on this host. */
  | 'host-admin'
  /** Changes only the caller's own paired-device credential (never another device's). */
  | 'device-self'
  /**
   * Reads the steward's ledger over RPC (M4 §6.4, C-M4-18): the four `steward.read.*` methods.
   * Independent of every other steward scope — a client granted `steward-answer` can answer a card
   * and still cannot read the project list, and `steward-read` cannot answer anything.
   */
  | 'steward-read'
  /** Answers a steward card (`steward.humanAction`, M4 §6.2 C-M4-6). Never answers for other scopes. */
  | 'steward-answer'
  /** Pauses and resumes projects globally or per project (`steward.control`, M4 §8.2 C-M4-23). */
  | 'steward-admin'

/**
 * Administrative permissions a paired runtime client holds only when granted at pairing time.
 *
 * The three steward scopes are here so a pairing can hand out **any subset** of them; none of them is
 * implied by another, and none is in `RUNTIME_PAIRED_STANDARD` (rpc-caller-scope.ts), which is the
 * unconditionally allowed set. That standard set includes `workspace`, i.e. running commands as this
 * host's user — so in M4 an on-host "read-only steward device" is still a device that could run any
 * command. Making a genuinely read-only pairing means taking `workspace` out of that set, which
 * changes every existing paired client and is explicitly out of M4's scope (design §6.4).
 */
export const RUNTIME_DEVICE_GRANTS = [
  'desktop-control',
  'steward-read',
  'steward-answer',
  'steward-admin'
] as const satisfies readonly RpcMethodPermission[]
export type RuntimeDeviceGrant = (typeof RUNTIME_DEVICE_GRANTS)[number]

export const RPC_METHOD_PERMISSIONS: readonly RpcMethodPermission[] = [
  'workspace',
  'desktop-control',
  'accounts-admin',
  'settings-write',
  'skills-admin',
  'pairing-admin',
  'host-admin',
  'device-self',
  'steward-read',
  'steward-answer',
  'steward-admin'
]
