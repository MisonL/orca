/**
 * Shipped-module graph guards for the orcad package: the single-file bundle plus the staged CJS
 * modules that ship beside it under node_modules.
 *
 * Upstream forbids electron in either graph — no Electron runtime backs the server. node:sqlite is
 * forbidden in the bundle; the staged Slack SDKs are the one documented exception worth seeing:
 * socket-mode reaches undici, whose SQLite cache store imports node:sqlite lazily inside a
 * constructor, and the orcad runtime is the pinned Node build, which provides it. The allowance is
 * per module, so any other staged graph that starts importing node:sqlite still fails the build.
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
  const shipped = [...bundleMetafiles, ...stagedMetafiles]
  const electronImporters = collectGraphImporters(
    shipped,
    (specifier) => specifier === 'electron' || specifier.startsWith('electron/')
  )
  if (electronImporters.size > 0) {
    throw new Error(
      `${electronImporters.size} module(s) in the shipped graphs import electron:\n${[
        ...electronImporters
      ].join('\n')}`
    )
  }
  const allowedSqliteModules = new Set(
    sqliteAllowedMetafiles.flatMap((metafile) => Object.keys(metafile.inputs ?? {}))
  )
  const sqliteImporters = [
    ...collectGraphImporters(shipped, (specifier) => specifier === 'node:sqlite')
  ]
  const forbidden = sqliteImporters.filter((file) => !allowedSqliteModules.has(file))
  if (forbidden.length > 0) {
    throw new Error(
      `${forbidden.length} module(s) outside the allowed staged graph import node:sqlite:\n${forbidden.join(
        '\n'
      )}`
    )
  }
}
