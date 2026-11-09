import { describe, expect, it } from 'vitest'
import { findCommandSpec, normalizeCommandPositionals, parseArgs } from '../args'
import { HANDLER_COMMAND_KEYS } from '../dispatch'
import { COMMAND_SPECS } from '../specs'

/**
 * `orca steward ledger decisions` is the one command a person replays a router judgement with, so its
 * flags are part of the contract: `--verify <id>`, `--project`, `--task`, `--include-sensitive`.
 */
const PATH = ['steward', 'ledger', 'decisions']

describe('steward ledger decisions spec', () => {
  it('is registered with the flags a replay needs', () => {
    const spec = findCommandSpec(COMMAND_SPECS, PATH)

    expect(spec).toBeDefined()
    for (const flag of ['verify', 'project', 'task', 'include-sensitive']) {
      expect(spec?.allowedFlags).toContain(flag)
    }
    expect(spec?.usage).toContain('--verify <decisionId>')
  })

  it('has a handler behind it', () => {
    expect(HANDLER_COMMAND_KEYS.has(PATH.join(' '))).toBe(true)
  })

  it('parses --verify as a valued flag, not a boolean', () => {
    const parsed = parseArgs(
      [...PATH, '--verify', '3'],
      COMMAND_SPECS.map((spec) => spec.path)
    )

    expect(parsed.flags.get('verify')).toBe('3')
    expect(normalizeCommandPositionals(COMMAND_SPECS, parsed).commandPath).toEqual(PATH)
  })
})
