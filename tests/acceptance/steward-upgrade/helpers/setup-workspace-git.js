// Create (or reuse) a git repo row for the acceptance checkout and answer the worktree id the
// steward project row must carry: `<repoId>::<absolute path>`.
const path = '/Users/qdm/accept/projects/acceptance'
try {
  await window.api.repos.add({ path, kind: 'git' })
} catch {
  // Already added is the normal rerun; the list below decides.
}
const list = await window.api.repos.list()
const repos = Array.isArray(list) ? list : (list.repos ?? [])
const repo = repos.find((entry) => entry.path === path)
if (!repo) {
  throw new Error('repo row not found after add')
}
return { key: `${repo.id}::${repo.path}`, repoId: repo.id }
