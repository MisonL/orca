import { describe, expect, it } from 'vitest'
import { assertOrcadModuleGraphs, collectGraphImporters } from './orcad-bundle-graph-gate.mjs'

function metafile(inputs) {
  return { inputs }
}

const sqliteUndici = {
  'node_modules/undici/lib/util/runtime-features.js': {
    imports: [{ path: 'node:sqlite', external: true, original: 'node:sqlite' }]
  }
}

describe('collectGraphImporters', () => {
  it('names the module that imports a matching specifier', () => {
    const found = collectGraphImporters(
      [metafile(sqliteUndici)],
      (specifier) => specifier === 'node:sqlite'
    )
    expect([...found]).toEqual(['node_modules/undici/lib/util/runtime-features.js'])
  })
})

describe('assertOrcadModuleGraphs', () => {
  it('passes when the bundle graph is clean of electron and node:sqlite', () => {
    expect(() =>
      assertOrcadModuleGraphs({
        bundleMetafiles: [metafile({ 'src/a.ts': {} })],
        stagedMetafiles: []
      })
    ).not.toThrow()
  })

  it('rejects an electron import anywhere, staged graphs included', () => {
    const staged = metafile({ 'node_modules/x/y.js': { imports: [{ original: 'electron' }] } })
    // Mutation: scan only the bundle metafiles → a staged CJS that requires electron ships and
    // the pinned-Node runtime dies at load.
    expect(() =>
      assertOrcadModuleGraphs({ bundleMetafiles: [metafile({})], stagedMetafiles: [staged] })
    ).toThrow(/electron/)
  })

  it('rejects node:sqlite in the bundle graph', () => {
    expect(() =>
      assertOrcadModuleGraphs({ bundleMetafiles: [metafile(sqliteUndici)], stagedMetafiles: [] })
    ).toThrow(/node:sqlite/)
  })

  it('confines node:sqlite to the staged graph it was allowed into, per module', () => {
    const slackStaged = metafile(sqliteUndici)
    expect(() =>
      assertOrcadModuleGraphs({
        bundleMetafiles: [metafile({})],
        stagedMetafiles: [slackStaged],
        sqliteAllowedMetafiles: [slackStaged]
      })
    ).not.toThrow()
    // An importer outside the allowed staged graph still fails: the allowance is per module, not
    // a global amnesty once one staged graph is permitted.
    const linearStaged = metafile({
      'node_modules/other/lib/x.js': { imports: [{ original: 'node:sqlite' }] }
    })
    expect(() =>
      assertOrcadModuleGraphs({
        bundleMetafiles: [metafile({})],
        stagedMetafiles: [slackStaged, linearStaged],
        sqliteAllowedMetafiles: [slackStaged]
      })
    ).toThrow(/node:sqlite/)
  })
})
