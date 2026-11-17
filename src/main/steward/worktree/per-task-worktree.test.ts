/**
 * Per-task workspaces (M4 §7): one directory per task, never one per project. The cases run against
 * a real temporary repository, because the contract is what git itself says — a worktree on its own
 * branch, a retry that lands in the same one, a branch that outlives a removal.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitRunner } from './per-task-worktree'
import {
  diffSummary,
  diskPressure,
  ensureTaskWorkspace,
  patchPath,
  removeTaskWorkspace,
  runsRoot,
  stewardBranch,
  worktreesRoot
} from './per-task-worktree'

const realGit: GitRunner = (cwd, args) => {
  try {
    const text = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return { ok: true, text }
  } catch (error) {
    return { ok: false, text: String(error) }
  }
}

const roots: string[] = []

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'steward-worktree-'))
  roots.push(root)
  const nested = join(root, 'project')
  execFileSync('git', ['init', '-q', '-b', 'main', nested], { stdio: 'ignore' })
  writeFileSync(join(nested, 'README.md'), '# project\n')
  execFileSync('git', ['add', '-A'], { cwd: nested, stdio: 'ignore' })
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init'],
    {
      cwd: nested,
      stdio: 'ignore'
    }
  )
  return nested
}

function makePlainDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'steward-nongit-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('a git project’s per-task workspace', () => {
  it('gives two tasks of one project two different checkouts on two branches', () => {
    const project = makeRepo()
    const one = ensureTaskWorkspace({ projectPath: project, taskId: 'aaaa1111-0000' }, realGit)
    const two = ensureTaskWorkspace({ projectPath: project, taskId: 'bbbb2222-0000' }, realGit)
    expect(one.ok && two.ok).toBe(true)
    if (!one.ok || !two.ok) {
      return
    }
    // Mutation: hand both the project's own `worktreeId` as their cwd → both are the project's
    // directory and this fails; two attempts would then edit one checkout at once.
    expect(one.workspace.cwd).not.toBe(two.workspace.cwd)
    expect(one.workspace.cwd).not.toBe(project)
    expect(one.workspace.kind).toBe('git-worktree')
    expect(existsSync(join(one.workspace.cwd, 'README.md'))).toBe(true)
    const branch = realGit(one.workspace.cwd, ['symbolic-ref', '--short', 'HEAD']).text.trim()
    expect(branch).toBe('steward/aaaa1111')
    // Mutation: put the worktrees inside the checkout (`.orca/steward/worktrees`) → the worker's own
    // tree shows up as an untracked directory of the project it is supposed to be isolated from.
    expect(one.workspace.cwd.startsWith(`${project}/`)).toBe(false)
    expect(realGit(project, ['status', '--porcelain']).text.trim()).toBe('')
  })

  it('answers the same workspace twice, and keeps the previous attempt’s work', () => {
    const project = makeRepo()
    const first = ensureTaskWorkspace({ projectPath: project, taskId: 'cccc3333-0000' }, realGit)
    expect(first.ok).toBe(true)
    if (!first.ok) {
      return
    }
    writeFileSync(join(first.workspace.cwd, 'work.txt'), 'attempt one\n')
    const again = ensureTaskWorkspace({ projectPath: project, taskId: 'cccc3333-0000' }, realGit)
    // Mutation: always `worktree add -b` → the second call fails on an existing branch, and a retry
    // loses the directory its predecessor was working in.
    expect(again).toEqual(first)
    expect(readFileSync(join(again.ok ? again.workspace.cwd : '', 'work.txt'), 'utf8')).toBe(
      'attempt one\n'
    )
  })

  it('starts from the branch a caller names, not the checkout’s', () => {
    const project = makeRepo()
    realGit(project, ['checkout', '-q', '-b', 'other'])
    const made = ensureTaskWorkspace(
      { projectPath: project, taskId: 'dddd4444-0000', base: 'main' },
      realGit
    )
    expect(made.ok).toBe(true)
    if (!made.ok) {
      return
    }
    const head = realGit(made.workspace.cwd, ['rev-parse', 'HEAD']).text
    const main = realGit(project, ['rev-parse', 'main']).text
    expect(head).toBe(main)
  })

  it('removes the checkout when the task is abandoned, and keeps its branch', () => {
    const project = makeRepo()
    const made = ensureTaskWorkspace({ projectPath: project, taskId: 'eeee5555-0000' }, realGit)
    expect(made.ok).toBe(true)
    if (!made.ok) {
      return
    }
    expect(removeTaskWorkspace({ projectPath: project, taskId: 'eeee5555-0000' }, realGit)).toEqual(
      {
        removed: true
      }
    )
    // Mutation: `rmSync` the directory without telling git → the repository keeps a stale worktree
    // entry, and this listing names it after the removal.
    expect(existsSync(made.workspace.cwd)).toBe(false)
    expect(realGit(project, ['worktree', 'list', '--porcelain']).text).not.toContain(
      made.workspace.cwd
    )
    // The root itself stays: it is outside the checkout, and a later task fills it again. What must
    // not stay is this task's own entry.
    expect(existsSync(worktreesRoot(project))).toBe(true)
    // The branch stays: a person who abandons a task may still want the code.
    expect(realGit(project, ['rev-parse', '--verify', stewardBranch('eeee5555-0000')]).ok).toBe(
      true
    )
  })

  it('summarises the branch’s changes against its base', () => {
    const project = makeRepo()
    const made = ensureTaskWorkspace({ projectPath: project, taskId: 'ffff6666-0000' }, realGit)
    expect(made.ok).toBe(true)
    if (!made.ok) {
      return
    }
    expect(diffSummary(made.workspace.cwd, 'main', realGit)).toBe('')
    writeFileSync(join(made.workspace.cwd, 'new.txt'), 'x\n')
    realGit(made.workspace.cwd, ['add', '-A'])
    realGit(made.workspace.cwd, [
      '-c',
      'user.email=t@e.com',
      '-c',
      'user.name=t',
      'commit',
      '-qm',
      'w'
    ])
    expect(diffSummary(made.workspace.cwd, 'main', realGit)).toBe('1 file changed, 1 insertion(+)')
  })
})

describe('a project that is not a repository', () => {
  it('gets a run directory beside its own files, never inside them', () => {
    const project = makePlainDir()
    const made = ensureTaskWorkspace({ projectPath: project, taskId: 'gggg7777-0000' }, realGit)
    expect(made.ok).toBe(true)
    if (!made.ok) {
      return
    }
    // Mutation: return `projectPath` itself → every task of a non-git project writes the same files.
    expect(made.workspace.kind).toBe('directory')
    expect(made.workspace.cwd).toBe(join(runsRoot(project), 'gggg7777-0000'))
    expect(existsSync(made.workspace.cwd)).toBe(true)
  })

  it('removes the run directory and its patch when the task is abandoned', () => {
    const project = makePlainDir()
    const made = ensureTaskWorkspace({ projectPath: project, taskId: 'hhhh8888-0000' }, realGit)
    expect(made.ok).toBe(true)
    const patch = patchPath(project, 'hhhh8888-0000')
    // Write the patch where `patchPath` says it lives.
    execFileSync('mkdir', ['-p', dirname(patch)])
    writeFileSync(patch, 'diff --git a/x b/x\n')
    expect(removeTaskWorkspace({ projectPath: project, taskId: 'hhhh8888-0000' }, realGit)).toEqual(
      {
        removed: true
      }
    )
    expect(existsSync(patch)).toBe(false)
  })

  it('treats a directory merely inside someone else’s checkout as not its own repository', () => {
    const project = makeRepo()
    const nested = join(project, 'sub')
    execFileSync('mkdir', ['-p', nested])
    const made = ensureTaskWorkspace({ projectPath: nested, taskId: 'iiii9999-0000' }, realGit)
    expect(made.ok).toBe(true)
    if (!made.ok) {
      return
    }
    // Mutation: trust `rev-parse --show-toplevel` without comparing it to the project path → the
    // subtask's work lands in a worktree the outer repository owns.
    expect(made.workspace.kind).toBe('directory')
    expect(made.workspace.cwd).toBe(join(runsRoot(nested), 'iiii9999-0000'))
  })
})

describe('disk pressure', () => {
  it('reports pressure from the free figure, and never deletes anything', () => {
    const project = makePlainDir()
    const marker = join(project, 'keep.txt')
    writeFileSync(marker, 'still here\n')
    // Mutation: treat pressure as a reason to prune workspaces → the marker is gone after this call.
    const pressured = diskPressure(project, Number.MAX_SAFE_INTEGER)
    expect(pressured.warning).toBe(true)
    expect(existsSync(marker)).toBe(true)
    expect(diskPressure(project, 0).warning).toBe(false)
  })

  it('does not warn about a volume it cannot read', () => {
    // Mutation: return a free figure of 0 on a read failure → every unreadable path looks full.
    expect(
      diskPressure(join(tmpdir(), 'no-such-dir-for-steward'), Number.MAX_SAFE_INTEGER)
    ).toEqual({
      warning: false,
      freeBytes: -1
    })
  })
})
