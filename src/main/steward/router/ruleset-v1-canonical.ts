/**
 * RULESET v1's canonical serializer, frozen beside its helpers. Copied verbatim from M3's `rules.ts`
 * on the same footing as the rest of `ruleset-v1-*`: a later change to the live canonicalizer must
 * not be able to move what v1 digests.
 */

/**
 * The judgement input, serialized the one way its digest can be recomputed: object keys sorted at
 * every depth, arrays in order. `snapshotJson` in the ledger is this exact string (design §5), so
 * two snapshots carrying the same facts digest the same however they were built.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalValue)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  const record = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonicalValue(record[key])])
  )
}
