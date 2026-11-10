/**
 * A small POSIX-shell word splitter for the bypass check (design §2.3): the command line is cut into
 * commands at its **unquoted** operators, and each command into words with quotes removed and
 * metacharacters left literal. `tokenizeStartupCommand` cannot serve here — it drops the quoting, so
 * `"a|b"` and `a|b` come back as the same token and a quoted `;` cannot be told from a real one.
 *
 * It knows the two things a command boundary needs: which operators the shell reads as boundaries,
 * and where the parentheses of a word are (`$(…)`, `array=(…)`) rather than a subshell's. It also
 * follows the two substitutions the shell really executes — `$(…)` and `` `…` `` — including inside
 * double quotes, because a verify that runs in one of them did run. `$var` stays literal text.
 */

/** Characters that end a command when they are not quoted. */
const OPERATORS: ReadonlySet<string> = new Set([';', '&', '|', '<', '>', '\n'])

/** One command's words, quotes removed; an empty list is an empty command (`a;;b`). */
export type ShellCommandWords = string[]

/** Whether the character at `index` is escaped: an odd run of backslashes precedes it. */
function isEscaped(line: string, index: number): boolean {
  let backslashes = 0
  while (line[index - 1 - backslashes] === '\\') {
    backslashes += 1
  }
  return backslashes % 2 === 1
}

/**
 * Where the `)` matching the `(` at `openIndex` is, or -1 when the line has none. Quoting inside the
 * substitution is its own context: a `)` in single quotes is literal, and `\"` does not close a
 * double quote.
 */
function findClosingParen(line: string, openIndex: number): number {
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let index = openIndex; index < line.length; index += 1) {
    const char = line[index]
    if (quote === "'") {
      if (char === "'") {
        quote = null
      }
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        index += 1
      } else if (char === '"') {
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

/** Where the backtick closing the one at `openIndex` is, or -1: `` \` `` inside it is literal. */
function findClosingBacktick(line: string, openIndex: number): number {
  for (let index = openIndex + 1; index < line.length; index += 1) {
    if (line[index] === '\\') {
      index += 1
      continue
    }
    if (line[index] === '`') {
      return index
    }
  }
  return -1
}

/** The commands a substitution runs, and where the character closing it is. */
type SubstitutionRead = { commands: ShellCommandWords[]; end: number }

/**
 * The commands of the substitution starting at `index` — a `$` whose next character is `(`, or a
 * backtick. Null when it never closes or its content does not parse: an unreadable substitution is
 * answered the same way as an unclosed quote, so a line that cannot be read is never called verified.
 */
function readSubstitution(line: string, index: number): SubstitutionRead | null {
  const backticked = line[index] === '`'
  const close = backticked ? findClosingBacktick(line, index) : findClosingParen(line, index + 1)
  if (close === -1) {
    return null
  }
  const commands = parseShellCommandWords(line.slice(index + (backticked ? 1 : 2), close))
  return commands === null ? null : { commands, end: close }
}

/** How many `$` end the word. `$$` is a special parameter, so only an odd run opens a substitution. */
function trailingDollarRun(word: string): number {
  let count = 0
  while (word[word.length - 1 - count] === '$') {
    count += 1
  }
  return count
}

/** Whether the `(` at `index` opens a substitution — `$(…)`, but not `$$(…)` or an escaped `\$(…)`. */
function startsSubstitution(line: string, index: number, word: string): boolean {
  return line[index] === '(' && trailingDollarRun(word) % 2 === 1 && !isEscaped(line, index - 1)
}

/**
 * The commands in `line`, or null when the quoting does not close. Whitespace separates words; an
 * unquoted operator or a subshell's parenthesis starts a new command. A `$( … )` or `` `…` `` is a
 * substitution the shell runs — its content is parsed as commands of this line and listed after the
 * line's own — whether it is bare or inside double quotes; inside single quotes both are literal.
 * A `(` after `=` (`array=(a b)`) is an array literal and stays inside the word.
 */
export function parseShellCommandWords(line: string): ShellCommandWords[] | null {
  const commands: ShellCommandWords[] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote: "'" | '"' | null = null
  /** How many word-internal parentheses are open (`array=(…)`, an escaped `\$(…)`): their `)` is text. */
  let wordParenDepth = 0
  /** A substitution with no literal text beside it still occupies a word (`$(a)#` is one word). */
  let substitutionWord = false
  /** Commands run by substitutions on this line; appended once the top-level ones are complete. */
  const nested: ShellCommandWords[] = []
  const endWord = (): void => {
    if (inWord) {
      words.push(word)
    }
    word = ''
    inWord = false
    substitutionWord = false
  }
  const endCommand = (): void => {
    endWord()
    commands.push(words)
    words = []
    wordParenDepth = 0
  }
  /** Record a substitution's commands; the `$` of a `$(` was already put in `word`. */
  const takeSubstitution = (index: number, substitution: SubstitutionRead): void => {
    if (line[index] === '$') {
      word = word.slice(0, -1)
    }
    if (word === '') {
      inWord = false
      // The substitution is the whole word so far: a `#` right after it continues that word.
      substitutionWord = true
    }
    nested.push(...substitution.commands)
  }
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote === "'") {
      // Single quotes are literal up to the closing one: no escapes, no operators, no substitution.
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
    if (quote === null && char === '#' && !inWord && !substitutionWord) {
      // A `#` where a word would start begins a comment: the shell never runs the rest of the line.
      break
    }
    if (char === '`') {
      // `` `…` `` runs what it contains, inside double quotes as well as outside them.
      const substitution = readSubstitution(line, index)
      if (substitution === null) {
        return null
      }
      takeSubstitution(index, substitution)
      index = substitution.end
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null
        continue
      }
      if (startsSubstitution(line, index, word)) {
        const substitution = readSubstitution(line, index - 1)
        if (substitution === null) {
          return null
        }
        takeSubstitution(index - 1, substitution)
        index = substitution.end
        continue
      }
      word += char
      inWord = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      inWord = true
      continue
    }
    if (startsSubstitution(line, index, word)) {
      // `echo $(a) b` is one command that runs `a`: the substitution's commands are kept apart so
      // the words around it stay in the command they belong to.
      const substitution = readSubstitution(line, index - 1)
      if (substitution === null) {
        return null
      }
      takeSubstitution(index - 1, substitution)
      index = substitution.end
      continue
    }
    if (char === '(' && (word.endsWith('=') || word.endsWith('$'))) {
      // An array literal's `(`, or the `(` of an escaped `\$(…)`: both are text inside the word.
      word += char
      wordParenDepth += 1
      inWord = true
      continue
    }
    if (char === ')') {
      if (wordParenDepth === 0) {
        endCommand()
      } else {
        word += char
        wordParenDepth -= 1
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
