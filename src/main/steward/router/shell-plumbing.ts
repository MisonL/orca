/**
 * The head of a reported command line when the shell took a trailing redirection or pipeline before
 * `orca steward verify` saw its argv (`2>&1`, `> file`, `| head -60`): the ledger records the command
 * without that plumbing, and the report may quote the line the worker typed.
 *
 * The scanner reads POSIX quoting only. It is deliberately narrow: a redirection consumes exactly
 * one target, so a word after that target is an argument of the head (not plumbing), process
 * substitution expands into argv, and `;`, a newline, `&&`, `||` or a bare `&` chain another
 * command. Anything it cannot prove to be plumbing answers null, and the caller falls back to its
 * exact comparison.
 */

/** The redirection operators this fallback accepts, longest spelling first. */
const REDIRECTION_OPERATORS: readonly string[] = ['>>', '>&', '>|', '<>', '<&', '>', '<']

export function plumbingHeadOf(line: string): string | null {
  const operator = firstUnquotedOperator(line)
  if (operator === null) {
    return null
  }
  const { index, char } = operator
  if (char === ';' || char === '\n' || char === '&') {
    return null
  }
  if (char === '|') {
    if (line[index + 1] === '|') {
      return null
    }
    return pipelineTailIsPlumbing(line.slice(index)) ? line.slice(0, index).trimEnd() : null
  }
  // A file descriptor written right before `<`/`>` (`2>&1`, `2> err.log`) belongs to the
  // redirection, not to the command — but only when it is a word of its own, not the end of
  // `cmd2>file`. The tail must be whole redirections (operator plus its one target) and then an
  // optional pipeline: a redirect consumes only its target, so any word after it is an argument of
  // the head and is not plumbing.
  let headEnd = index
  let digitsStart = index
  while (digitsStart > 0 && isAsciiDigit(line[digitsStart - 1])) {
    digitsStart -= 1
  }
  if (digitsStart < index && (digitsStart === 0 || /\s/.test(line[digitsStart - 1]))) {
    headEnd = digitsStart
  }
  return redirectionTailIsPlumbing(line.slice(headEnd)) ? line.slice(0, headEnd).trimEnd() : null
}

/** The first unquoted control operator in `line`, with its index; null when there is none. */
function firstUnquotedOperator(line: string): { index: number; char: string } | null {
  let quote: "'" | '"' | null = null
  for (let index = 0; index < line.length; index += 1) {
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
    if (';&|<>'.includes(char) || char === '\n') {
      return { index, char }
    }
  }
  return null
}

/**
 * Whether `tail` (starting at a redirection's fd or operator) is a run of redirections each with
 * its one target, optionally followed by a pipeline. A target that starts a process substitution,
 * or a word with no operator, is not plumbing.
 */
function redirectionTailIsPlumbing(tail: string): boolean {
  let index = 0
  while (true) {
    index = skipBlanks(tail, index)
    if (index === tail.length) {
      return true
    }
    if (tail[index] === '|') {
      return pipelineTailIsPlumbing(tail.slice(index))
    }
    index = readRedirectionGroup(tail, index)
    if (index === -1) {
      return false
    }
  }
}

/** The index after one redirection (operator plus target), or -1 when the word is not one. */
function readRedirectionGroup(tail: string, start: number): number {
  let index = start
  while (index < tail.length && isAsciiDigit(tail[index])) {
    index += 1
  }
  const operator = REDIRECTION_OPERATORS.find((candidate) => tail.startsWith(candidate, index))
  if (operator === undefined) {
    return -1
  }
  return readShellWord(tail, skipBlanks(tail, index + operator.length))
}

/** The index after one shell word (quotes kept together), or -1 when no word starts here. */
function readShellWord(text: string, start: number): number {
  if (start >= text.length || text[start] === '(') {
    return -1
  }
  let quote: "'" | '"' | null = null
  let index = start
  for (; index < text.length; index += 1) {
    const char = text[index]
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
    if (/\s/.test(char) || ';&|<>'.includes(char)) {
      break
    }
  }
  if (quote !== null || index === start) {
    return -1
  }
  return index
}

/** One word here is spaces and tabs, never a newline: that separates commands in a shell line. */
function skipBlanks(text: string, start: number): number {
  let index = start
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) {
    index += 1
  }
  return index
}

function isAsciiDigit(char: string): boolean {
  return char >= '0' && char <= '9'
}

/**
 * Whether everything from the first pipeline on is pipelines and redirections only: no `;`,
 * newline, `||`, or `&` outside `>&`, `&>` and `|&`. The segments after `|` were run by the shell,
 * not by verify, but the head command itself ran and was recorded.
 */
function pipelineTailIsPlumbing(tail: string): boolean {
  let quote: "'" | '"' | null = null
  for (let index = 0; index < tail.length; index += 1) {
    const char = tail[index]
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
    if (char === ';' || char === '\n') {
      return false
    }
    if (char === '&') {
      const previous = tail[index - 1]
      const next = tail[index + 1]
      if (previous !== '>' && previous !== '|' && next !== '>') {
        return false
      }
      continue
    }
    if (char === '|' && tail[index + 1] === '|') {
      return false
    }
  }
  return quote === null
}
