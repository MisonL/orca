// Main-process modules the Node-mode CLI loads after electron-vite replaces out/main.
// Kept out of plain-node-entry-guard.ts so that file stays under its max-lines budget.

export const PROFILE_STATE_CLI_ENTRY_NAMES = [
  'access',
  'active-location',
  'storage-classification',
  'offline-settings',
  'backup-path',
  'database-recovery',
  'domain-reader',
  'recovery-command'
].map((module) => `persistence/profile-state/profile-state-${module}`)

// `orca steward` handlers require these main-process modules at runtime.
export const STEWARD_CLI_ENTRY_NAMES = [
  'ledger/store',
  'ledger/store-suggestions',
  'ledger/open-ledger-readonly',
  'ledger/open-ledger',
  'ledger/record-launch',
  'ledger/command-evidence',
  'ledger/run-migration',
  'router/decision-inputs',
  'router/ruleset-versions',
  'router/evidence'
].map((module) => `steward/${module}`)

// The plugin-authoring handler requires this checker by path; registering it keeps the emitted file
// a build contract instead of an accident of main's own graph reaching it today.
export const PLUGIN_CLI_ENTRY_NAMES = ['plugins/testing/plugin-editor-static-check']
