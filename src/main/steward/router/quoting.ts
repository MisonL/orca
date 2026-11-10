/**
 * A small POSIX-shell word splitter for the bypass check (design §2.3): the command line is cut into
 * commands at its **unquoted** operators, and each command into words with quotes removed and
 * metacharacters left literal. `tokenizeStartupCommand` cannot serve here — it drops the quoting, so
 * `"a|b"` and `a|b` come back as the same token and a quoted `;` cannot be told from a real one.
 *
 * This is not a full shell parser: expansions (`$(…)`, `$var`, backticks) are kept as literal text,
 * which is all the bypass check needs — it asks which command runs, not what the arguments expand to.
 */

/** Characters that end a command when they are not quoted. */
const OPERATORS: ReadonlySet<string> = new Set([';', '&', '|', '<', '>', '\n'])

/**
 * Whether a parenthesis stands alone as a subshell's boundary (`(a; b)`, `a && (b)`) instead of
 * belonging to a word: `$(date)`, `array=(1 2)`. A `(` does when no word has started; a `)` does
 * unless the word it closes can be completed — a parenthesis inside a word is kept as it is.
 */
function isStructuralParenthesis(char: '(' | ')', inWord: boolean): boolean {
  return char === '(' ? !inWord : inWord
}

/** One command's words, quotes removed; an empty list is an empty command (`a;;b`). */
export type ShellCommandWords = string[]

/**
 * The commands in `line`, or null when the quoting does not close. A command that only whitespace
 * separates is one command; an operator starts a new one.
 */
export function parseShellCommandWords(line: string): ShellCommandWords[] | null {
  const commands: ShellCommandWords[] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote: "'" | '"' | null = null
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
    if (OPERATORS.has(char)) {
      endCommand()
      continue
    }
    if ((char === '(' || char === ')') && !isStructuralParenthesis(char, inWord)) {
      word += char
      inWord = true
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
  return commands.filter((command) => command.length > 0)
}
