import { bootStewardLedgerAndRouter } from './steward-boot-ordering'
import { folderLookupOf } from '../steward/router/project-directory'
import { ghExecFileAsync } from '../git/runner'
import {
  noteStewardGithubPollStart,
  stewardGithubBudgetDelayMs
} from '../github/pr-refresh-pacing-instance'
import { createRunUsageLookup } from '../steward/budget/run-usage-lookup'
import { initializeMainProcessI18nAndMenu } from './main-process-i18n-menu'
import { mainProcessState as state } from './main-process-state'
import { initializeReadyFoundation } from './main-process-ready-foundation'
import { initializeReadyRuntimeServices } from './main-process-ready-runtime'
import { releaseDesktopActivationAfter } from './serve-desktop-activation'
import {
  initializeMainProcessRuntimeLaunch,
  type MainProcessRuntimeLaunchOptions
} from './main-process-runtime-launch'

export async function initializeMainProcessReady(
  launchOptions: MainProcessRuntimeLaunchOptions
): Promise<void> {
  const options: MainProcessRuntimeLaunchOptions = {
    ...launchOptions,
    openMainWindow: releaseDesktopActivationAfter(
      state.desktopActivationGate,
      launchOptions.openMainWindow
    )
  }
  try {
    await initializeReadyFoundation()
    await state.wslMoveStartupRewriteReady
    await initializeReadyRuntimeServices()
    // Window creation can proceed while translations and the native menu initialize.
    const i18nAndMenuReady = initializeMainProcessI18nAndMenu()
    state.mainProcessI18nReady = i18nAndMenuReady.catch(() => {})
    // Join both branches before cleanup can close the profile writer.
    const results = await Promise.allSettled([
      i18nAndMenuReady,
      initializeMainProcessRuntimeLaunch(options)
    ])
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason
      }
    }
    // The runtime can create terminals now, so the ledger can bring back the runs it left open.
    // Last, and never fatal: the steward ledger is an addition to startup, not a prerequisite.
    // Waiting for the daemon PTY provider first is load-bearing, not politeness: recovery decides
    // every run from the daemon's session inventory, and boot declines all of them while that
    // inventory is unproven. Probing before the provider exists therefore recovers nothing and marks
    // nothing needs-human — exactly what a cold daemon start used to do — so the order here is what
    // makes recovery happen at all. The gate fails open: a provider that never arrives still boots
    // the ledger, which then keeps its conservative behaviour.
    try {
      await bootStewardLedgerAndRouter(
        state.localPtyProviderStartupReady,
        () => state.runtime,
        // §9's budget block, read from the profile on every dispatch the router makes. A profile that
        // never mentions it answers undefined, and `budgetPlanOf` turns that into "no dollar gate".
        () => state.store?.getSettings().stewardBudget,
        // §9: the desktop holds the transcript scanners, so an ended run is priced from its own
        // session; a host without them records no cost row and settles at the reserved estimate.
        createRunUsageLookup(() => ({ claude: state.claudeUsage })),
        // M4 §7: a folder project's workspace id is `folder:<id>` and carries no path, so the profile
        // is the only place that can place one — the same lookup the daemon builds from its profile.
        folderLookupOf(() => state.store?.getFolderWorkspaces?.() ?? []),
        // M4 §5.2: the GitHub poll reads its watch block from the same profile on every five-minute
        // pass, and queues behind the app's own PR-refresh budget instead of adding a second clock
        // to the same rate limit. A profile that never mentions `stewardGithub` polls nothing.
        {
          settings: () => state.store?.getSettings().stewardGithub,
          runGh: (args) => ghExecFileAsync([...args], { idempotent: true }),
          budgetDelayMs: stewardGithubBudgetDelayMs,
          notePollStart: noteStewardGithubPollStart
        },
        // M4 §5.3: the IM block from the same profile; a profile that never mentions `stewardIm`
        // starts no platform connection. Credentials sit beside the ledger, not in the profile.
        () => state.store?.getSettings().stewardIm,
        // M5 §4.4: the look block, read on every pass. A profile that never mentions
        // `stewardLookAround` schedules no look at all.
        () => state.store?.getSettings().stewardLookAround
      )
    } catch (error) {
      console.error('[steward] ledger boot failed; startup continues without it:', error)
    }
  } catch (error) {
    // Startup now exits after failure; reopening would use a closing profile writer.
    state.desktopActivationGate = null
    try {
      await state.store?.freezeWritesAsync()
      state.profileStateAdmission?.release()
      state.profileStateAdmission = undefined
    } catch (closeError) {
      console.error(
        '[persistence] Failed to close profile persistence after startup failure:',
        closeError
      )
    }
    throw error
  }
}
