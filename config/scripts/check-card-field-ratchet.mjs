import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { readTrackedSources, runCountRatchet } from './ratchet-baseline.mjs'

// Ratchet raw reads of decision card payload fields (verdict, produced) in the steward view directory.
// Cards render StewardDecisionView — the shared projection masks produced strings through
// ALLOWED_PRODUCED_PATHS — so every raw payload read is a place a new UI feature can grow a
// dependency the shared view never projected. Counts only go DOWN; extend the shared view instead.

const BASELINE_PATH = 'config/card-field-reader-baseline.txt'
const SCAN_ROOT = 'src/renderer/src/components/steward'
const HEADER = [
  '# Raw member/element reads of decision card payload fields (verdict, produced), per file,',
  '# under src/renderer/src/components/steward (tests, fixtures and test support excluded).',
  '# This is a RATCHET: counts may only go DOWN. The cards render StewardDecisionView; the',
  '# strings under produced are masked in src/shared/steward-decision-view.ts through',
  '# ALLOWED_PRODUCED_PATHS, and that projection is the one place the masking rule lives.',
  '# A new raw payload read needs review: extend the shared view first, then lower this',
  '# baseline — never raise it for a new read.',
  '# Prune after removing reads: pnpm check:card-field-reader-ratchet --prune'
]

// Member reads (`x.verdict`, `x?.verdict`) and element reads (`x['verdict']`, ``x[`verdict`]``);
// object keys and loose identifiers do not match. A dotted write (`x.produced = …`) counts as a
// read — an upward-only bias. Element reads after a PascalCase name or `>` are treated as indexed
// types (`StewardDecision['produced']`). Computed-key (`x[k]`) and destructuring reads are not
// counted yet; comments that spell a dotted read count too.
const CARD_FIELD_MEMBER_READ = /\??\.\s*(?:verdict|produced)\b/g
const CARD_FIELD_ELEMENT_READ =
  /(?<!(?:\b[A-Z][\w$]*|>)\s*)\[\s*['"`](?:verdict|produced)['"`]\s*\]/g

// Harnesses and fixtures seed decisions for tests; they never render a card.
const TEST_SUPPORT_PATH =
  /(?:\.(?:(?:test|spec)(?:-fixture|-support)?|fixture)|-test-(?:harness|fixtures?))\.tsx?$/

export function isScannedPath(rel) {
  return rel.startsWith(`${SCAN_ROOT}/`) && /\.(ts|tsx)$/.test(rel) && !TEST_SUPPORT_PATH.test(rel)
}

export function countCardFieldReads(sourceText) {
  return (
    (sourceText.match(CARD_FIELD_MEMBER_READ)?.length ?? 0) +
    (sourceText.match(CARD_FIELD_ELEMENT_READ)?.length ?? 0)
  )
}

export function collectCardFieldReads(root = process.cwd()) {
  const counts = new Map()
  for (const [rel, source] of readTrackedSources(root, [SCAN_ROOT], isScannedPath)) {
    const count = countCardFieldReads(source)
    if (count > 0) {
      counts.set(rel, count)
    }
  }
  return counts
}

export function main(root = process.cwd(), arg = undefined) {
  return runCountRatchet(
    {
      name: 'card-field-reader',
      baselinePath: BASELINE_PATH,
      header: HEADER,
      collect: collectCardFieldReads,
      unit: 'card field read(s)',
      fix: [
        'New card payload reads go through the shared projection: add the fact to StewardDecisionView',
        'in src/shared/steward-decision-view.ts (ALLOWED_PRODUCED_PATHS for produced facts), then',
        'consume the view field. A deliberate baseline edit requires reviewer sign-off.'
      ]
    },
    root,
    arg
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.cwd(), process.argv[2]))
}
