/**
 * The rule table's versions (M4 design C-M4-24): that v1 stays frozen byte for byte, and that every
 * version judges from the trigger and draft it is handed rather than from a default of its own.
 *
 * The second property is the one that is easy to lose: a version whose `judge` ignored its input and
 * rebuilt a trigger would still pass a "v1 equals v2 on a message" test, and would silently turn
 * every recorded tick into a dispatch during `--verify`. So each version is exercised with several
 * triggers here, in its own right.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROUTER_RULE_TABLE } from './evaluate'
import {
  draftPlan,
  externalTrigger,
  messageTrigger,
  routedSnapshot,
  tickTrigger
} from './evaluate.test-support'
import { RULESET_V1_TABLE } from './ruleset-v1-evaluate'
import { RULESET_V2_TABLE } from './ruleset-v2-evaluate'
import {
  CURRENT_RULESET_VERSION,
  RULESET_VERSIONS,
  judgementJsonOf,
  type RuleJudgement,
  type RulesetVersion
} from './ruleset-versions'

const here = import.meta.dirname

/**
 * The sha256 of every frozen v1 source file. A change to any of them is a change to history:
 * `--verify` would then recompute old decisions with code their version never ran. A new version
 * goes in new files; these are stamped once, in the commit that froze them.
 *
 * Mutation: `sed -i '' 's/^const MAX_ATTEMPTS = 1/const MAX_ATTEMPTS = 2/' ruleset-v1-rules.ts`
 * turns this red.
 */
const FROZEN_V1_FILES: Record<string, string> = {
  'ruleset-v1-rules.ts': '4ec62544f01945b388966089481cc8e0c6976dc8f91b2147038b23e720537099',
  'ruleset-v1-evaluate.ts': '223212b0773dec20b79caf7c35d1737a30e29a2fb829cb1ec52dfb526c03ad9d',
  'ruleset-v1-evaluate-escalation.ts':
    'cd0f4b743253c44af2f75a2932665d5dc018dfc1906406c39870d118687cc691',
  'ruleset-v1-predicates.ts': '89bb28620a7e3f79e2c77026fc1a81a9e6dbdf53c382081e22a8694aee913890',
  'ruleset-v1-canonical.ts': '4cf34255a1ef808745675dff2ae1ff5294201594c43b1b669f35b7e0143bd994'
}

function hashOf(file: string): string {
  return createHash('sha256')
    .update(readFileSync(join(here, file), 'utf8'))
    .digest('hex')
}

/**
 * The sha256 of every frozen v2 source file, stamped in the commit that froze them (the same rule as
 * v1: a new meaning goes in new files). Mutation: any edit to a `ruleset-v2-*` file turns this red.
 */
const FROZEN_V2_FILES: Record<string, string> = {
  'ruleset-v2-rules.ts': '43607d04ba62e915344e7ceef6861091e33ad5afcf838643d8eaa13ec1b94287',
  'ruleset-v2-evaluate.ts': '6348176935c2ac77f96d79b586a8c24a40465a2092256d6cd45943e74910b036',
  'ruleset-v2-evaluate-escalation.ts':
    '4fa82ffaef18e367f6baac4242716d32b2518fc84b0ecf0fd2d9c7913cc18dae'
}

const VERSIONS: RulesetVersion[] = [1, 2, 3]

describe('RULESET_VERSIONS', () => {
  it('keeps v1 at M3’s seven rules while the live table grows to eight', () => {
    expect(CURRENT_RULESET_VERSION).toBe(3)
    expect(RULESET_V1_TABLE).toHaveLength(7)
    expect(ROUTER_RULE_TABLE).toHaveLength(8)
    expect(RULESET_V1_TABLE.map((entry) => entry.rule)).toEqual([
      'escalate-ambiguous',
      'accept-report',
      'retry-run',
      'budget-stop',
      'admission-deferred',
      'dispatch-task',
      'wait'
    ])
    expect(ROUTER_RULE_TABLE.some((entry) => entry.rule === 'external-task')).toBe(true)
    // Separate arrays: a shared reference would let an edit to one version redefine the other.
    expect(RULESET_V1_TABLE).not.toBe(ROUTER_RULE_TABLE)
  })

  it('froze v2 at the eight rules the live table held when v3 opened', () => {
    // Same names, same order: v3 may change meanings, never the table's shape.
    expect(RULESET_V2_TABLE.map((entry) => entry.rule)).toEqual(
      ROUTER_RULE_TABLE.map((entry) => entry.rule)
    )
    expect(RULESET_V2_TABLE).not.toBe(ROUTER_RULE_TABLE)
  })

  it('never changes a frozen v1 source file', () => {
    for (const [file, expected] of Object.entries(FROZEN_V1_FILES)) {
      expect({ file, hash: hashOf(file) }).toEqual({ file, hash: expected })
    }
  })

  it('never changes a frozen v2 source file', () => {
    for (const [file, expected] of Object.entries(FROZEN_V2_FILES)) {
      expect({ file, hash: hashOf(file) }).toEqual({ file, hash: expected })
    }
  })

  it.each(VERSIONS)('version %i judges from the trigger it is handed', (version) => {
    // Mutation: let a version's `judge` rebuild its input (fix the trigger to `messageTrigger()`),
    // or make `judgeV1` call today's `evaluate` — the tick or the external trigger below then routes
    // like a message and the assertions fail.
    const judge = RULESET_VERSIONS[version].judge
    const message = judge({
      snapshot: routedSnapshot(),
      trigger: messageTrigger(),
      draft: draftPlan()
    })
    const tick = judge({ snapshot: routedSnapshot(), trigger: tickTrigger(), draft: draftPlan() })
    expect(message.rule).toBe('dispatch-task')
    expect(tick.rule).toBe('wait')
  })

  it('v2 judges the external trigger; an object already in flight waits, and v1 has no rule for it', () => {
    const unclaimed = { originInFlight: false }
    const claimed = { originInFlight: true }
    const v2 = RULESET_VERSIONS[2].judge
    const v1 = RULESET_VERSIONS[1].judge
    expect(
      v2({ snapshot: routedSnapshot(unclaimed), trigger: externalTrigger(), draft: draftPlan() })
        .rule
    ).toBe('external-task')
    // An object already being worked on merges into that work instead of dispatching (§5.1): no other
    // rule claims an `external` trigger, so the verdict is `wait`.
    expect(
      v2({ snapshot: routedSnapshot(claimed), trigger: externalTrigger(), draft: draftPlan() })
    ).toEqual({ rule: 'wait', kind: 'wait' })
    // v1 predates the eighth rule, so the same trigger is a `wait` there — which is exactly why a
    // decision recorded under v1 can never be an `external-task`.
    expect(
      v1({ snapshot: routedSnapshot(unclaimed), trigger: externalTrigger(), draft: draftPlan() })
        .rule
    ).toBe('wait')
  })

  it.each(VERSIONS)('version %i: the same trigger and draft judge identically twice', (version) => {
    const judge = RULESET_VERSIONS[version].judge
    const input = {
      snapshot: routedSnapshot(),
      trigger: messageTrigger(),
      draft: draftPlan()
    }
    expect(judgementJsonOf(judge(input))).toBe(judgementJsonOf(judge(input)))
  })

  it('records a verdict as its two facts, canonically', () => {
    const judgement: RuleJudgement = { rule: 'wait', kind: 'wait' }
    expect(judgementJsonOf(judgement)).toBe('{"kind":"wait","rule":"wait"}')
  })

  it('v1 and v2 agree where no eighth rule claims the trigger', () => {
    const input = {
      snapshot: routedSnapshot(),
      trigger: messageTrigger(),
      draft: draftPlan()
    }
    expect(RULESET_VERSIONS[1].judge(input)).toEqual(RULESET_VERSIONS[2].judge(input))
  })
})
