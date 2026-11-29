/**
 * Where a project's files live (M4 §7). Git worktree ids carry the path; folder workspace ids are
 * `folder:<id>` and carry none, so a host that can place them supplies the lookup. The smoke that
 * first opened the C-M4-21 gate escalated on folder projects precisely because the drafter's cwd and
 * the dispatcher's workspace read the id differently; these cases pin the single reader both use.
 */
import { describe, expect, it } from 'vitest'
import { projectCwdOf, projectDirectoryOf } from './project-directory'
import * as s from './runner.test-support'

describe('projectDirectoryOf', () => {
  it('reads the path out of a git worktree id', () => {
    expect(projectDirectoryOf('repo-1::/Users/me/app')).toBe('/Users/me/app')
    // Mutation: split on the first `::` → a path that itself contains `::` comes back truncated.
    expect(projectDirectoryOf('repo::/tmp/a::b')).toBe('/tmp/a::b')
  })

  it("asks the host for a folder workspace's path, and only for folder ids", () => {
    const asked: string[] = []
    const folder = (id: string): string | null => {
      asked.push(id)
      return '/Users/me/folder'
    }
    expect(projectDirectoryOf('folder:abc', folder)).toBe('/Users/me/folder')
    expect(projectDirectoryOf('repo-1::/Users/me/app', folder)).toBe('/Users/me/app')
    expect(asked).toEqual(['abc'])
  })

  it('answers null, not the id itself, when nobody can place the folder', () => {
    // Mutation: fall back to the id → the dispatcher creates `folder:abc/.orca/...` beside the app.
    expect(projectDirectoryOf('folder:abc')).toBeNull()
    expect(projectDirectoryOf('folder:abc', () => null)).toBeNull()
    expect(projectDirectoryOf('folder:')).toBeNull()
  })

  it('answers null for an id that names no directory', () => {
    expect(projectDirectoryOf('/w')).toBeNull()
    expect(projectDirectoryOf('repo-1::')).toBeNull()
  })

  it("refuses a resolver's relative answer, which would otherwise resolve under this process's cwd", () => {
    // Mutation: accept whatever the resolver says → `folder:abc` with the answer `folder:abc` builds
    // a `folder:abc/` directory beside the app instead of refusing.
    expect(projectDirectoryOf('folder:abc', () => 'folder:abc')).toBeNull()
    expect(projectDirectoryOf('folder:abc', () => '/abs/folder')).toBe('/abs/folder')
  })
})

describe('projectCwdOf', () => {
  it('reads the project row and resolves both shapes', () => {
    const store = s.makeStore()
    store.upsertProject({
      id: 'p-git',
      worktreeId: 'repo::/tmp/git',
      kind: 'git',
      permissionLevel: 'standard'
    })
    store.upsertProject({
      id: 'p-folder',
      worktreeId: 'folder:abc',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    const folder = (id: string): string | null => (id === 'abc' ? '/tmp/folder' : null)
    expect(projectCwdOf(store, 'p-git', folder)).toBe('/tmp/git')
    expect(projectCwdOf(store, 'p-folder', folder)).toBe('/tmp/folder')
    // Mutation: hold the resolver optional and fall back to the row's id → a dispatcher path of
    // `folder:abc/.orca/steward/runs/<task>` is created outside any project.
    expect(projectCwdOf(store, 'p-folder')).toBeNull()
    expect(projectCwdOf(store, 'missing', folder)).toBeNull()
  })
})
