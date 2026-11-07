/**
 * The two ways in: the `view.steward` shortcut opens the view and lets §7.1 pick the tab, while a
 * notification click must land on 待你拍板 whichever tab the view would have chosen (§6.5).
 *
 * Both run through the plugin-replacement gate for the same reason the other view commands do, so a
 * replacement command keeps whatever authority it had.
 */
import type { StewardOpenRequest } from '../../../../shared/ui-chrome-types'
import { runBuiltInOrReplacement } from '@/lib/plugin-command-replacements'

type StewardOpenStore = {
  openStewardPage: () => void
  openStewardDecisions: () => void
}

export function openStewardFromCommand(
  store: StewardOpenStore,
  request?: StewardOpenRequest
): void {
  runBuiltInOrReplacement('view.steward', () => {
    if (request?.focusDecisions === true) {
      store.openStewardDecisions()
      return
    }
    store.openStewardPage()
  })
}
