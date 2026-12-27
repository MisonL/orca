import type { HandlerGroup } from './handler-group-manifest'

// The steward commands answer from the ledger file and never contact a runtime; they live apart from
// the manifest so its list stays within its line budget as the steward surface grows.
export const STEWARD_HANDLER_GROUP: HandlerGroup = {
  name: 'steward',
  keys: [
    'steward ledger list',
    'steward ledger show',
    'steward ledger decisions',
    'steward ledger suggestions',
    'steward verify',
    'steward suggest',
    'steward migrate'
  ],
  load: async () => (await import('./handlers/steward.js')).STEWARD_HANDLERS
}
