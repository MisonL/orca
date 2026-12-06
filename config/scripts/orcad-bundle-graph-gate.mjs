/**
 * Shipped-module graph guards for the orcad package: the single-file bundle plus the staged CJS
 * modules that ship beside it under node_modules.
 *
 * Upstream forbids electron in either graph — no Electron runtime backs the server. node:sqlite is
 * forbidden in the bundle; the staged Slack SDKs are the one documented exception worth seeing:
 * socket-mode reaches undici, whose SQLite cache store imports node:sqlite lazily inside a
 * constructor, and the orcad runtime is the pinned Node build, which provides it. The allowance is
 * per staged graph object, so neither the bundle graph nor another staged graph can borrow it.
 */
export function collectGraphImporters(metafiles, matches) {
  const importers = new Set()
  for (const metafile of metafiles) {
    for (const [file, info] of Object.entries(metafile.inputs ?? {})) {
      for (const imported of info.imports ?? []) {
        if (matches(imported.original ?? imported.path)) {
          importers.add(file)
        }
      }
    }
  }
  return importers
}

export function assertOrcadModuleGraphs({
  bundleMetafiles,
  stagedMetafiles,
  sqliteAllowedMetafiles = []
}) {
  const problems = []
  const electronImporters = collectGraphImporters(
    [...bundleMetafiles, ...stagedMetafiles],
    (specifier) => specifier === 'electron' || specifier.startsWith('electron/')
  )
  if (electronImporters.size > 0) {
    problems.push(
      `${electronImporters.size} module(s) in the shipped graphs import electron:\n${[
        ...electronImporters
      ].join('\n')}`
    )
  }
  // Two passes, not one filtered set: scanning both graphs together and then filtering by module
  // path would let the bundle graph borrow the staged allowance whenever another dependency pulls
  // the same module (e.g. undici) into the bundle.
  const bundleSqlite = [...collectGraphImporters(bundleMetafiles, isSqliteSpecifier)]
  if (bundleSqlite.length > 0) {
    problems.push(
      `${bundleSqlite.length} module(s) in the bundle graph import node:sqlite:\n${bundleSqlite.join(
        '\n'
      )}`
    )
  }
  // The allowance belongs to the allowed staged graph OBJECTS themselves, not to the module paths
  // they contain: neither the bundle graph nor a different staged graph can borrow it by pulling
  // in the same undici file.
  const sqliteAllowedGraphs = new Set(sqliteAllowedMetafiles)
  const stagedSqlite = stagedMetafiles.flatMap((metafile) =>
    sqliteAllowedGraphs.has(metafile)
      ? []
      : [...collectGraphImporters([metafile], isSqliteSpecifier)]
  )
  if (stagedSqlite.length > 0) {
    problems.push(
      `${stagedSqlite.length} module(s) outside the allowed staged graph import node:sqlite:\n${stagedSqlite.join(
        '\n'
      )}`
    )
  }
  if (problems.length > 0) {
    throw new Error(problems.join('\n'))
  }
}

function isSqliteSpecifier(specifier) {
  return specifier === 'node:sqlite'
}
