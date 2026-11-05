import type { StewardProject } from './types'

/** The three permission levels a project can be at, in the order the product defines them. */
export type PermissionLevel = StewardProject['permissionLevel']

/**
 * The flags that start the agent with the approval gate switched off. v1 only launches Claude Code,
 * so this is the one flag that turns a launch into a full-access one; a second provider's bypass
 * flag belongs here when its provider lands.
 */
export const BYPASS_PERMISSION_FLAGS: readonly string[] = ['--dangerously-skip-permissions']

/** The levels from most to least permissive; recovery takes the stricter of two. */
const LEVEL_RANK: Record<PermissionLevel, number> = { restricted: 0, standard: 1, full: 2 }

/** Whether one argv entry is a bypass flag. Exact match: `--dangerously-skip-permissions=x` is not one. */
export function isBypassPermissionFlag(token: string): boolean {
  return BYPASS_PERMISSION_FLAGS.includes(token)
}

/** Whether a command vector starts the agent with the approval gate off. */
export function argvCarriesBypass(argv: readonly string[]): boolean {
  return argv.some(isBypassPermissionFlag)
}

/**
 * The same question for a recorded recipe, which the ledger stores as shell text rather than argv:
 * `claude '--dangerously-skip-permissions'` must read as full access. Matched at a token boundary so
 * a prompt that merely mentions the flag does not count.
 */
export function textCarriesBypass(text: string): boolean {
  return /(^|[\s'"])(--dangerously-skip-permissions)(?=$|[\s'"=])/.test(text)
}

/**
 * The level a launch actually ran at, derived from the arguments that took effect: a bypass flag
 * means full access, anything else is a standard launch. `agentCommand` is only consulted when the
 * ledger recorded no separate argument string (pre-v3 rows), because it repeats the same flags.
 *
 * This is the honest answer to "what level was this?" — seeding a fixed level would make the ledger
 * claim a permission decision the launch never made.
 */
export function permissionLevelForRecipe(agentArgs: string, agentCommand = ''): PermissionLevel {
  return textCarriesBypass(agentArgs.trim() ? agentArgs : agentCommand) ? 'full' : 'standard'
}

/** The stricter of two levels: `restricted` beats `standard` beats `full`. */
export function stricterPermissionLevel(
  left: PermissionLevel,
  right: PermissionLevel
): PermissionLevel {
  return LEVEL_RANK[left] <= LEVEL_RANK[right] ? left : right
}

export type BypassStrip = { argv: string[]; removed: string[] }

/**
 * The command vector with every bypass flag removed from anywhere in it, and the flags it removed.
 * Recovery uses this to replay a full-access recipe at a level the project is no longer at; null when
 * there was nothing to strip, so a caller can tell "unchanged" from "stripped to nothing".
 */
export function withoutBypassFlags(argv: readonly string[]): BypassStrip | null {
  const kept: string[] = []
  const removed: string[] = []
  for (const token of argv) {
    if (isBypassPermissionFlag(token)) {
      removed.push(token)
      continue
    }
    kept.push(token)
  }
  return removed.length === 0 ? null : { argv: kept, removed }
}
