/**
 * Which steward this page shows, across restarts (M4 §6.4).
 *
 * `remoteSource` used to live in component state only, so a desktop told to show another machine's
 * steward came back on its own the next time the page mounted. The choice is remembered the way the
 * page's own tab is — one `window.api.ui.set` — and the value is an environment id, which survives a
 * rename and can be checked against the catalog when the page loads.
 *
 * An id the catalog no longer holds (the environment was unpaired) is **not** an error: it is read as
 * "this machine", because a page left pointing at a steward that is gone would show a refusal banner
 * on every open with no way back except the picker.
 */

/** The stored value for "this machine's steward". Spelled out rather than `null`: `null` in a
 *  persisted snapshot means "unset", and the two are the same answer here but not the same bytes. */
export const LOCAL_STEWARD_SOURCE = 'local'

/** What `ui.set` accepts for the field: `local`, or an environment id. */
export function stewardRemoteSourceOf(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || value === LOCAL_STEWARD_SOURCE) {
    return null
  }
  return value
}

/** The value to persist for a choice; the inverse of `stewardRemoteSourceOf`. */
export function persistedStewardSourceOf(source: string | null): string {
  return source ?? LOCAL_STEWARD_SOURCE
}

/**
 * A stored id as the page should open it: the id itself when the catalog still has it, otherwise
 * this machine. Never throws for a malformed value — the field arrived from a file.
 */
export function resolveStoredStewardSource(
  stored: unknown,
  knownIds: readonly string[]
): string | null {
  const source = stewardRemoteSourceOf(stored)
  return source !== null && knownIds.includes(source) ? source : null
}
