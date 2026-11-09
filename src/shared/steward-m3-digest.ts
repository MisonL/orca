import { createHash } from 'node:crypto'

/**
 * The one digest a steward decision's snapshot is recorded under (design §5):
 * `snapshotDigest = sha256(snapshotJson)`. It lives in `shared` because both halves need it and
 * only `main` and the CLI may not import from each other: the router's settle path (main) writes the
 * digest, and `orca steward ledger decisions --verify` (cli) recomputes it.
 *
 * The input is the exact string the ledger stores, byte for byte. Nothing here parses, normalizes
 * or re-serializes the JSON: a recomputation has to hash the stored bytes, or a reordered or
 * re-spaced copy would "verify" against a snapshot the router never digested.
 */
export function snapshotDigestOf(snapshotJson: string): string {
  return createHash('sha256').update(snapshotJson, 'utf8').digest('hex')
}
