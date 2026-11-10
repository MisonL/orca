import { describe, expect, it } from 'vitest'
import { parseShellCommandWords } from './quoting'

/**
 * The bypass check reads commands, not text, so the splitter's boundary rule is the thing that
 * decides whether a worker's line counts as going through verify. These cases pin the rule itself:
 * an operator only ends a command when the shell would read it as one.
 */

describe('parseShellCommandWords', () => {
  it('splits commands at unquoted operators', () => {
    expect(parseShellCommandWords('a b; c && d | e')).toEqual([['a', 'b'], ['c'], ['d'], ['e']])
    expect(parseShellCommandWords('a\nb')).toEqual([['a'], ['b']])
  })

  it('keeps an operator inside quotes as part of its argument', () => {
    expect(parseShellCommandWords(`node -e "a|b"`)).toEqual([['node', '-e', 'a|b']])
    expect(parseShellCommandWords(`grep 'x;y' file`)).toEqual([['grep', 'x;y', 'file']])
    expect(parseShellCommandWords(`echo "a && b"`)).toEqual([['echo', 'a && b']])
    // One word, so no boundary is created between the words of the quoted text.
    expect(parseShellCommandWords(`printf 'orca steward verify'`)).toEqual([
      ['printf', 'orca steward verify']
    ])
    expect(parseShellCommandWords(`printf 'a; orca steward verify'`)).toEqual([
      ['printf', 'a; orca steward verify']
    ])
  })

  it('honours backslash escapes and rejects an unclosed quote', () => {
    expect(parseShellCommandWords('a\\;b c')).toEqual([['a;b', 'c']])
    expect(parseShellCommandWords(`echo "say \\"hi\\""`)).toEqual([['echo', 'say "hi"']])
    expect(parseShellCommandWords(`echo 'unclosed`)).toBeNull()
    expect(parseShellCommandWords(`echo "unclosed`)).toBeNull()
  })

  it('keeps expansions literal and drops empty commands', () => {
    expect(parseShellCommandWords('echo $(date)')).toEqual([['echo', '$(date)']])
    expect(parseShellCommandWords('a;;b')).toEqual([['a'], ['b']])
    expect(parseShellCommandWords('   ')).toEqual([])
  })
})
