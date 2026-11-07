import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'
import type {
  StewardAddNoteArgs,
  StewardChangedPayload,
  StewardGetRunArgs,
  StewardGetRunResult,
  StewardListProjectEventsArgs,
  StewardListProjectEventsResult,
  StewardListProjectsResult,
  StewardListRunsArgs,
  StewardListRunsResult,
  StewardSetDecisionHandledArgs,
  StewardSetProjectPermissionArgs,
  StewardWriteResult
} from '../../shared/steward-view-types'

export const stewardApi = {
  listProjects: (): Promise<StewardListProjectsResult> =>
    ipcRenderer.invoke('steward:listProjects'),
  listProjectEvents: (
    args: StewardListProjectEventsArgs
  ): Promise<StewardListProjectEventsResult> =>
    ipcRenderer.invoke('steward:listProjectEvents', args),
  listRuns: (args?: StewardListRunsArgs): Promise<StewardListRunsResult> =>
    ipcRenderer.invoke('steward:listRuns', args),
  getRun: (args: StewardGetRunArgs): Promise<StewardGetRunResult> =>
    ipcRenderer.invoke('steward:getRun', args),
  setProjectPermission: (args: StewardSetProjectPermissionArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:setProjectPermission', args),
  addNote: (args: StewardAddNoteArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:addNote', args),
  setDecisionHandled: (args: StewardSetDecisionHandledArgs): Promise<StewardWriteResult> =>
    ipcRenderer.invoke('steward:setDecisionHandled', args),
  onChanged: (callback: (payload: StewardChangedPayload) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: StewardChangedPayload) =>
      callback(payload)
    ipcRenderer.on('steward:changed', listener)
    return () => ipcRenderer.removeListener('steward:changed', listener)
  }
} satisfies PreloadApi['steward']
