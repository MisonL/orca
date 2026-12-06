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

describe('graph separation', () => {
  it('does not let the bundle graph borrow the staged allowlist by module path', () => {
    const slackStaged = metafile(sqliteUndici)
    // Same module path as the allowed undici file, but reached through the bundle graph: another
    // dependency pulling undici into the bundle must fail even while the staged copy is allowed.
    expect(() =>
      assertOrcadModuleGraphs({
        bundleMetafiles: [metafile(sqliteUndici)],
        stagedMetafiles: [slackStaged],
        sqliteAllowedMetafiles: [slackStaged]
      })
    ).toThrow(/node:sqlite/)
  })

  it('reports electron and node:sqlite violations together, not one per round', () => {
    const both = metafile({
      'src/bad.ts': {
        imports: [{ original: 'electron' }, { original: 'node:sqlite' }]
      }
    })
    let message = ''
    try {
      assertOrcadModuleGraphs({ bundleMetafiles: [both], stagedMetafiles: [] })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toMatch(/electron/)
    expect(message).toMatch(/node:sqlite/)
  })
})

describe('staged graph separation', () => {
  it('does not let one non-allowed staged graph borrow the allowance by module path', () => {
    const slackStaged = metafile(sqliteUndici)
    // A second staged graph reaching the same undici path must fail: the allowance belongs to the
    // slack graph itself, not to the module path it happens to contain.
    const otherStaged = metafile(sqliteUndici)
    expect(() =>
      assertOrcadModuleGraphs({
        bundleMetafiles: [metafile({})],
        stagedMetafiles: [slackStaged, otherStaged],
        sqliteAllowedMetafiles: [slackStaged]
      })
    ).toThrow(/node:sqlite/)
  })
})
