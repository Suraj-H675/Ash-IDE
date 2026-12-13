import { ipcRenderer } from 'electron'
import type { DashboardRevealAgentArgs, DashboardSnapshot } from '../../shared/dashboard-snapshot'
import type { PreloadApi } from '../api-types'

export const dashboardApi = {
  openPopout: (): Promise<void> => ipcRenderer.invoke('dashboardPopout:open'),

  publishSnapshot: (snapshot: DashboardSnapshot, streamId: number): Promise<void> =>
    ipcRenderer.invoke('dashboard:publishSnapshot', snapshot, streamId),
  getPopoutStreamId: (): Promise<number | null> =>
    ipcRenderer.invoke('dashboard:getPopoutStreamId'),
  onPopoutStreamChanged: (callback: (streamId: number | null) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, streamId: number | null): void =>
      callback(streamId)
    ipcRenderer.on('dashboard:popoutStreamChanged', listener)
    return () => ipcRenderer.removeListener('dashboard:popoutStreamChanged', listener)
  },
  onSnapshotRequested: (callback: () => void): (() => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('dashboard:snapshotRequested', listener)
    return () => ipcRenderer.removeListener('dashboard:snapshotRequested', listener)
  },
  onRevealAgent: (callback: (args: DashboardRevealAgentArgs) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, args: DashboardRevealAgentArgs): void =>
      callback(args)
    ipcRenderer.on('ui:revealDashboardAgent', listener)
    return () => ipcRenderer.removeListener('ui:revealDashboardAgent', listener)
  },
  onAckAgent: (callback: (paneKey: string, intent: 'view' | 'explicit') => void): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      ack: { paneKey: string; intent: 'view' | 'explicit' }
    ): void => callback(ack.paneKey, ack.intent)
    ipcRenderer.on('ui:ackDashboardAgent', listener)
    return () => ipcRenderer.removeListener('ui:ackDashboardAgent', listener)
  },

  requestSnapshot: (): Promise<void> => ipcRenderer.invoke('dashboard:requestSnapshot'),
  onSnapshot: (callback: (snapshot: DashboardSnapshot) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: DashboardSnapshot): void =>
      callback(snapshot)
    ipcRenderer.on('dashboard:snapshot', listener)
    return () => ipcRenderer.removeListener('dashboard:snapshot', listener)
  },
  revealAgent: (args: DashboardRevealAgentArgs): Promise<void> =>
    ipcRenderer.invoke('dashboardPopout:revealAgent', args),
  ackAgent: (paneKey: string, intent: 'view' | 'explicit'): Promise<void> =>
    ipcRenderer.invoke('dashboardPopout:ackAgent', { paneKey, intent })
} satisfies PreloadApi['dashboard']
