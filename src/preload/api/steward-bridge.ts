import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'
import type {
  StewardAddNoteArgs,
  StewardChangedPayload,
  StewardGetRunArgs,
  StewardGetRunResult,
  StewardHumanActionArgs,
  StewardListDecisionsArgs,
  StewardListDecisionsResult,
  StewardListOutcomeRowsResult,
  StewardListOutcomesArgs,
  StewardListOutcomesResult,
  StewardListProjectEventsArgs,
  StewardListProjectEventsResult,
  StewardListProjectsResult,
  StewardListRunsArgs,
  StewardListRunsResult,
  StewardListTasksArgs,
  StewardListTasksResult,
  StewardSetDecisionHandledArgs,
  StewardSetProjectPermissionArgs,
  StewardSubmitMessageArgs,
  StewardWriteResult,
  StewardCreateScheduleArgs,
  StewardCreateScheduleResult,
  StewardListSchedulesArgs,
  StewardListSchedulesResult
} from '../../shared/steward-view-types'
import type {
  StewardClearLookAroundPauseArgs,
  StewardDismissSuggestionArgs,
  StewardListDismissedSuggestionsArgs,
  StewardListDismissedSuggestionsResult,
  StewardListSuggestionsArgs,
  StewardListSuggestionsResult,
  StewardLookStatusResult,
  StewardStartSuggestionResult,
  StewardSuggestionTargetArgs
} from '../../shared/steward-look-view-types'

export const stewardApi = {
  listProjects: (): Promise<StewardListProjectsResult> =>
    ipcRenderer.invoke('steward:listProjects'),
  listProjectEvents: (
    args: StewardListProjectEventsArgs
  ): Promise<StewardListProjectEventsResult> =>
    ipcRenderer.invoke('steward:listProjectEvents', args),
  listRuns: (args?: StewardListRunsArgs): Promise<StewardListRunsResult> =>
    ipcRenderer.invoke('steward:listRuns', args),
  // 成果段 (§10): a projection over rows the ledger already holds; it writes nothing.
  listOutcomeRows: (): Promise<StewardListOutcomeRowsResult> =>
    ipcRenderer.invoke('steward:listOutcomeRows'),
  getRun: (args: StewardGetRunArgs): Promise<StewardGetRunResult> =>
    ipcRenderer.invoke('steward:getRun', args),
  setProjectPermission: (args: StewardSetProjectPermissionArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:setProjectPermission', args),
  addNote: (args: StewardAddNoteArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:addNote', args),
  setDecisionHandled: (args: StewardSetDecisionHandledArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:setDecisionHandled', args),
  listDecisions: (args?: StewardListDecisionsArgs): Promise<StewardListDecisionsResult> =>
    ipcRenderer.invoke('steward:listDecisions', args),
  submitMessage: (args: StewardSubmitMessageArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:submitMessage', args),
  humanAction: (args: StewardHumanActionArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:humanAction', args),
  /**
   * M3 (R11B-1): the ledger's tasks, optionally one project's. `summary` is masked unless the caller
   * opts in; the acceptance text never crosses IPC.
   */
  listTasks: (args?: StewardListTasksArgs): Promise<StewardListTasksResult> =>
    ipcRenderer.invoke('steward:listTasks', args),
  /** M3 (R11B-2): the conclusions of the given runs; a run without one is absent. */
  listOutcomes: (args: StewardListOutcomesArgs): Promise<StewardListOutcomesResult> =>
    ipcRenderer.invoke('steward:listOutcomes', args),
  /** M4 §5.4: the project's timers (or every project's, with no `projectId`), oldest first. */
  listSchedules: (args?: StewardListSchedulesArgs): Promise<StewardListSchedulesResult> =>
    ipcRenderer.invoke('steward:listSchedules', args),
  /** M4 §5.4: create one timer. Desktop-local, per §6.2's two-remote-writes rule. */
  createSchedule: (args: StewardCreateScheduleArgs): Promise<StewardCreateScheduleResult> =>
    ipcRenderer.invoke('steward:createSchedule', args),
  // M5 §4.6/§4.7: the suggestions' lifecycle and the look's per-project state, desktop-local.
  listSuggestions: (args?: StewardListSuggestionsArgs): Promise<StewardListSuggestionsResult> =>
    ipcRenderer.invoke('steward:listSuggestions', args),
  dismissSuggestion: (args: StewardDismissSuggestionArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:dismissSuggestion', args),
  listDismissedSuggestions: (
    args?: StewardListDismissedSuggestionsArgs
  ): Promise<StewardListDismissedSuggestionsResult> =>
    ipcRenderer.invoke('steward:listDismissedSuggestions', args),
  startSuggestion: (args: StewardSuggestionTargetArgs): Promise<StewardStartSuggestionResult> =>
    ipcRenderer.invoke('steward:startSuggestion', args),
  lookStatus: (): Promise<StewardLookStatusResult> => ipcRenderer.invoke('steward:lookStatus'),
  clearLookAroundPause: (args: StewardClearLookAroundPauseArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:clearLookAroundPause', args),
  remoteRead: (args) => ipcRenderer.invoke('steward:remote:read', args),
  remoteAnswer: (args) => ipcRenderer.invoke('steward:remote:answer', args),
  remoteControl: (args) => ipcRenderer.invoke('steward:remote:control', args),
  onChanged: (callback: (payload: StewardChangedPayload) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: StewardChangedPayload) =>
      callback(payload)
    ipcRenderer.on('steward:changed', listener)
    return () => ipcRenderer.removeListener('steward:changed', listener)
  }
} satisfies PreloadApi['steward']
