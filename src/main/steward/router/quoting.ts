/**
 * A small POSIX-shell word splitter for the bypass check (design §2.3): the command line is cut into
 * commands at its **unquoted** operators, and each command into words with quotes removed and
 * metacharacters left literal. `tokenizeStartupCommand` cannot serve here — it drops the quoting, so
 * `"a|b"` and `a|b` come back as the same token and a quoted `;` cannot be told from a real one.
 *
 * This is not a full shell parser. It knows the two things a command boundary needs: which operators
 * the shell reads as boundaries, and which parentheses belong to a word (`$(…)`) rather than standing
 * as a subshell (`(…)`). Everything else — `$var`, backticks — is kept as literal text.
 */

/** Characters that end a command when they are not quoted. */
const OPERATORS: ReadonlySet<string> = new Set([';', '&', '|', '<', '>', '\n'])

/** One command's words, quotes removed; an empty list is an empty command (`a;;b`). */
export type ShellCommandWords = string[]

/** Where the `)` matching the `(` at `openIndex` is, or -1 when the line has none. */
function findClosingParen(line: string, openIndex: number): number {
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let index = openIndex; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (char === quote) {
        quote = null
      }
      continue
    }
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
      if (depth === 0) {
        return index
      }
    }
  }
  return -1
}

/**
 * The commands in `line`, or null when the quoting does not close. Whitespace separates words; an
 * unquoted operator or a subshell's parenthesis starts a new command. A `(` after `$` is a command
 * substitution — the shell does run what is inside it — so its content is parsed as commands of its
 * own; a `(` after `=` (`array=(a b)`) is an array literal and stays inside the word.
 */
export function parseShellCommandWords(line: string): ShellCommandWords[] | null {
  const commands: ShellCommandWords[] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote: "'" | '"' | null = null
  /** How many array-literal parentheses are open: a `)` inside one belongs to the word. */
  let arrayDepth = 0
  /** Commands run by substitutions on this line; appended once the top-level ones are complete. */
  const nested: ShellCommandWords[] = []
  const endWord = (): void => {
    if (inWord) {
      words.push(word)
      word = ''
      inWord = false
    }
  }
  const endCommand = (): void => {
    endWord()
    commands.push(words)
    words = []
    arrayDepth = 0
  }
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote === "'") {
      // Single quotes are literal up to the closing one: no escapes, no operators.
      if (char === "'") {
        quote = null
      } else {
        word += char
      }
      inWord = true
      continue
    }
    if (char === '\\' && index + 1 < line.length) {
      word += line[index + 1]
      inWord = true
      index += 1
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null
      } else {
        word += char
      }
      inWord = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      inWord = true
      continue
    }
    if (char === '(' && word.endsWith('$')) {
      // `$( … )`: the shell runs the inside, so its commands are commands of this line.
      const close = findClosingParen(line, index)
      if (close === -1) {
        return null
      }
      const inner = parseShellCommandWords(line.slice(index + 1, close))
      if (inner === null) {
        return null
      }
      // `echo $(a) b` is one command that runs `a`: the substitution's commands are kept apart so
      // the words around it stay in the command they belong to.
      word = word.slice(0, -1)
      if (word === '') {
        inWord = false
      }
      nested.push(...inner)
      index = close
      continue
    }
    if (char === '(' && word.endsWith('=')) {
      word += char
      arrayDepth += 1
      inWord = true
      continue
    }
    if (char === ')') {
      if (arrayDepth === 0) {
        endCommand()
      } else {
        word += char
        arrayDepth -= 1
        inWord = true
      }
      continue
    }
    if (char === '(' || OPERATORS.has(char)) {
      endCommand()
      continue
    }
    if (/\s/.test(char)) {
      endWord()
      continue
    }
    word += char
    inWord = true
  }
  if (quote !== null) {
    return null
  }
  endCommand()
  return [...commands, ...nested].filter((command) => command.length > 0)
}
