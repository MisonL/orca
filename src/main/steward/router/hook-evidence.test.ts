import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedger, type LedgerStore } from '../ledger/store'
import { bypassed, recordToolCallBypass } from './hook-evidence'

/**
 * The bypass check (design §2.3): a `Bash` call counts as going through verify only when the shell
 * really runs `… steward verify`, judged on the parsed tokens rather than on the raw text.
 */

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

afterEach(() => {
  for (const store of openStores.splice(0)) {
    store.close()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function makeStore(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-hook-'))
  temporaryDirectories.push(directory)
  const store = openLedger(join(directory, 'ledger.db'))
  openStores.push(store)
  return store
}

/** One project, one task and the given run on its own pty, recorded through the normal write path. */
function seedRun(store: LedgerStore, run: { id: string; ptyId: string }): void {
  store.upsertProject({ id: 'p1', worktreeId: 'w1', kind: 'git', permissionLevel: 'standard' })
  store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a' })
  store.startRun({
    id: run.id,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    agentCommand: 'claude',
    agentArgs: '',
    agentEnv: {},
    cwd: '/repo',
    environmentId: '/repo',
    ptyId: run.ptyId,
    worktreeId: 'w1'
  })
}

const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })

describe('bypassed', () => {
  it('flags a Bash call that bypassed verify', () => {
    expect(bypassed(bash('pnpm test'))).toBe(true)
    expect(bypassed(bash('orca steward verify -- pnpm test'))).toBe(false)
  })

  it('is not fooled by a literal that merely looks like verify', () => {
    expect(bypassed(bash("printf 'orca steward verify'; pnpm test"))).toBe(true)
  })

  it('accepts the executable names and paths the spec names', () => {
    for (const binary of [
      'orca',
      'orca-dev',
      'orca-ide',
      '/usr/local/bin/orca',
      './node_modules/.bin/orca'
    ]) {
      expect(bypassed(bash(`${binary} steward verify -- true`))).toBe(false)
    }
  })

  it('counts a verify segment anywhere in the command line', () => {
    expect(bypassed(bash('cd repo && orca steward verify -- pnpm test'))).toBe(false)
    expect(bypassed(bash('pnpm build; orca steward verify -- true'))).toBe(false)
  })

  it('does not accept a verify word run by something else, or split by a separator', () => {
    expect(bypassed(bash('echo steward verify'))).toBe(true)
    expect(bypassed(bash('orca run steward verify'))).toBe(true)
    // `;` ends the command, so the next token starts a new one called `steward`.
    expect(bypassed(bash('orca; steward verify'))).toBe(true)
  })

  it('treats an operator inside quotes as an argument, not a command boundary', () => {
    expect(bypassed(bash('orca steward verify -- node -e "a|b"'))).toBe(false)
    expect(bypassed(bash("orca steward verify -- grep 'x;y' file"))).toBe(false)
    expect(bypassed(bash('orca steward verify -- node -e "a && b"'))).toBe(false)
  })

  it('treats an unquoted operator as a command boundary', () => {
    expect(bypassed(bash('orca steward verify -- x; pnpm test'))).toBe(false)
    // A second command after `&&` does not undo the verify the first one ran.
    expect(bypassed(bash('orca steward verify -- true && pnpm test'))).toBe(false)
    // A verify word after a pipe is a command of its own, not one this line runs through orca.
    expect(bypassed(bash('pnpm test | steward verify'))).toBe(true)
  })

  it('counts a verify run inside a subshell or a command substitution', () => {
    expect(bypassed(bash('(orca steward verify -- true)'))).toBe(false)
    expect(bypassed(bash('( orca steward verify -- true )'))).toBe(false)
    expect(bypassed(bash('orca steward verify -- (true)'))).toBe(false)
    expect(bypassed(bash('orca steward verify -- true && (cd sub && pnpm test)'))).toBe(false)
    expect(bypassed(bash('array=(a b); orca steward verify -- true'))).toBe(false)
    // The shell runs what is inside `$(…)`, so the call in it is a real one.
    expect(bypassed(bash('echo $(orca steward verify -- true)'))).toBe(false)
  })

  it('counts a verify run inside a quoted or backticked substitution', () => {
    expect(bypassed(bash('echo "$(orca steward verify -- true)"'))).toBe(false)
    expect(bypassed(bash('X="$(orca steward verify -- true)"'))).toBe(false)
    expect(bypassed(bash('echo `orca steward verify -- true`'))).toBe(false)
    expect(bypassed(bash('echo "`orca steward verify -- true`"'))).toBe(false)
  })

  it('keeps a quoted literal of a substitution a bypass', () => {
    expect(bypassed(bash("echo '$(orca steward verify -- true)'"))).toBe(true)
    expect(bypassed(bash("echo '`orca steward verify -- true`'"))).toBe(true)
  })

  it('ignores a comment, so a quoted word in one cannot mark the run unverified', () => {
    expect(bypassed(bash("orca steward verify -- pnpm test # don't"))).toBe(false)
    expect(bypassed(bash('orca steward verify -- pnpm test # see $(FOO'))).toBe(false)
  })

  it('does not let a # right after a substitution hide the commands that follow it', () => {
    // bash continues the word: `echo $(a)# ; cmd` still runs `cmd`.
    expect(bypassed(bash('echo $(a)# ; orca steward verify -- true'))).toBe(false)
  })

  it('ends the substitution word at the space, so a comment really starts there', () => {
    // `#` after whitespace begins a comment, so the verify to its right never runs.
    expect(bypassed(bash('echo $(a) #b ; orca steward verify -- true'))).toBe(true)
  })

  it('does not read $$( as a substitution the shell runs', () => {
    expect(bypassed(bash('echo "$$(orca steward verify -- true)"'))).toBe(true)
  })

  it('does not answer for anything but a Bash call with a command', () => {
    expect(
      bypassed({ tool_name: 'Read', tool_input: { command: 'orca steward verify -- x' } })
    ).toBe(false)
    expect(bypassed({ tool_name: 'Bash' })).toBe(false)
    // An unclosed quote leaves the real argv unknown, so verify is not proven to have run.
    expect(bypassed(bash("orca steward verify -- echo 'unclosed"))).toBe(true)
  })
})

describe('recordToolCallBypass', () => {
  it('attributes a bypass event to the run behind the pane', () => {
    const store = makeStore()
    seedRun(store, { id: 'r1', ptyId: 'pty-1' })

    const result = recordToolCallBypass({
      store,
      paneKey: 'pane-1',
      resolvePtyId: () => 'pty-1',
      payload: { tool_name: 'Bash', tool_input: { command: 'pnpm test' } }
    })

    expect(result).toEqual({ recorded: true, runId: 'r1', reason: 'no-verify' })
    expect(store.listEvents('r1').map((event) => event.kind)).toContain('evidence-bypass')
  })

  it('writes nothing for a verified call, a non-Bash tool or an unknown pane', () => {
    const store = makeStore()
    seedRun(store, { id: 'r1', ptyId: 'pty-1' })
    const resolvePtyId = () => 'pty-1'

    expect(
      recordToolCallBypass({
        store,
        paneKey: 'pane-1',
        resolvePtyId,
        payload: bash('orca steward verify -- pnpm test')
      })
    ).toEqual({ recorded: false })
    expect(
      recordToolCallBypass({
        store,
        paneKey: 'pane-1',
        resolvePtyId,
        payload: { tool_name: 'Read', tool_input: {} }
      })
    ).toEqual({ recorded: false })
    expect(
      recordToolCallBypass({
        store,
        paneKey: 'pane-unknown',
        resolvePtyId: () => 'pty-unknown',
        payload: bash('pnpm test')
      })
    ).toEqual({ recorded: false })

    // `startRun` records no event of its own; only the bypass would have added one.
    expect(store.listEvents('r1')).toEqual([])
  })
})
