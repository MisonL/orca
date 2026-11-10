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

  it('treats a subshell parenthesis as a command boundary', () => {
    // A subshell is a command of its own: `(orca …)` must not read as the word `(orca`.
    expect(parseShellCommandWords('(orca steward verify -- true)')).toEqual([
      ['orca', 'steward', 'verify', '--', 'true']
    ])
    expect(parseShellCommandWords('( orca steward verify -- true )')).toEqual([
      ['orca', 'steward', 'verify', '--', 'true']
    ])
    expect(parseShellCommandWords('a -- (true)')).toEqual([['a', '--'], ['true']])
    expect(parseShellCommandWords('a && (cd sub && b)')).toEqual([['a'], ['cd', 'sub'], ['b']])
  })

  it('keeps parentheses that belong to a word', () => {
    // An array assignment's parentheses are part of the assignment, not a command.
    expect(parseShellCommandWords('array=(a b); c')).toEqual([['array=(a', 'b)'], ['c']])
    // A command substitution's content is commands the shell runs, listed after the line's own.
    expect(parseShellCommandWords('echo $(a | b) c')).toEqual([['echo', 'c'], ['a'], ['b']])
    expect(parseShellCommandWords('x=$(a; b)')).toEqual([['x='], ['a'], ['b']])
    expect(parseShellCommandWords('echo $(x')).toBeNull()
  })

  it('follows a substitution inside double quotes, and keeps single quotes literal', () => {
    // The shell runs what is inside `$( … )` and `` `…` `` even when they are quoted with `"`.
    expect(parseShellCommandWords('echo "$(a | b)"')).toEqual([['echo'], ['a'], ['b']])
    expect(parseShellCommandWords('X="$(a)"')).toEqual([['X='], ['a']])
    expect(parseShellCommandWords('echo "`a; b`"')).toEqual([['echo'], ['a'], ['b']])
    // Single quotes are literal: neither runs anything.
    expect(parseShellCommandWords("echo '$(a)'")).toEqual([['echo', '$(a)']])
    expect(parseShellCommandWords("echo '`a`'")).toEqual([['echo', '`a`']])
  })

  it('reads an escaped substitution as text, and an unclosed backtick as unparseable', () => {
    expect(parseShellCommandWords('echo \\$(a)')).toEqual([['echo', '$(a)']])
    expect(parseShellCommandWords('echo `a')).toBeNull()
    expect(parseShellCommandWords('echo "`a"')).toBeNull()
  })

  it('drops a comment, and keeps a # that does not start a word', () => {
    expect(parseShellCommandWords('a # b')).toEqual([['a']])
    expect(parseShellCommandWords("orca steward verify -- pnpm test # don't")).toEqual([
      ['orca', 'steward', 'verify', '--', 'pnpm', 'test']
    ])
    expect(parseShellCommandWords('echo hi#there')).toEqual([['echo', 'hi#there']])
    expect(parseShellCommandWords('echo "# x"')).toEqual([['echo', '# x']])
  })

  it('keeps a # right after a substitution inside the word it follows', () => {
    // `$(a)` is the whole word so far, so the `#` continues it instead of starting a comment.
    expect(parseShellCommandWords('echo $(a)#b')).toEqual([['echo', '#b'], ['a']])
    expect(parseShellCommandWords('echo $(a)# ; b')).toEqual([['echo', '#'], ['b'], ['a']])
    // A substitution beside literal text already keeps the word open, and an empty word still pushes.
    expect(parseShellCommandWords('echo $(a) b')).toEqual([['echo', 'b'], ['a']])
    expect(parseShellCommandWords('echo "" b')).toEqual([['echo', '', 'b']])
  })

  it('reads $$( as a parameter followed by text, not a substitution', () => {
    expect(parseShellCommandWords('echo "$$(a)"')).toEqual([['echo', '$$(a)']])
    expect(parseShellCommandWords('echo $$$(a)')).toEqual([['echo', '$$'], ['a']])
  })

  it('honours backslash escapes and rejects an unclosed quote', () => {
    expect(parseShellCommandWords('a\\;b c')).toEqual([['a;b', 'c']])
    expect(parseShellCommandWords(`echo "say \\"hi\\""`)).toEqual([['echo', 'say "hi"']])
    expect(parseShellCommandWords(`echo 'unclosed`)).toBeNull()
    expect(parseShellCommandWords(`echo "unclosed`)).toBeNull()
  })

  it('keeps expansions literal and drops empty commands', () => {
    expect(parseShellCommandWords('echo $date')).toEqual([['echo', '$date']])
    expect(parseShellCommandWords('a;;b')).toEqual([['a'], ['b']])
    expect(parseShellCommandWords('   ')).toEqual([])
  })
})
