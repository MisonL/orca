/**
 * `gh`'s `[host/]owner/repo` reference, shared by the poller and the settings UI so both accept
 * exactly the same strings. The host is kept because it is part of the repository's identity: an
 * enterprise GitHub's `acme/app` is a different repository from github.com's (§5.1).
 */
export type GithubRepoRef = { host: string; ownerRepo: string }

export function parseGithubRepoRef(value: string): GithubRepoRef | null {
  const parts = value
    .trim()
    .split('/')
    .map((part) => part.trim())
  if (parts.some((part) => part === '')) {
    return null
  }
  if (parts.length === 2) {
    return { host: 'github.com', ownerRepo: parts.join('/') }
  }
  if (parts.length === 3) {
    return { host: parts[0] as string, ownerRepo: parts.slice(1).join('/') }
  }
  return null
}

/**
 * The identity the poller dedupes on: a github.com repository stays bare (`owner/repo`), any other
 * host keeps its prefix. Settings UIs compare this key, not the typed string, so `acme/app` and
 * `github.com/acme/app` are refused as the same repository up front instead of silently never
 * polling.
 */
export function githubRepoRefKey(ref: GithubRepoRef): string {
  return ref.host === 'github.com' ? ref.ownerRepo : `${ref.host}/${ref.ownerRepo}`
}
