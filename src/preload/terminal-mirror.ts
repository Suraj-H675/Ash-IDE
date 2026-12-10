import { contextBridge, ipcRenderer } from 'electron'
import type {
  TerminalMirrorApi,
  TerminalMirrorEvent
} from '../shared/terminal/replay/terminal-mirror'

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('terminalMirror', {
    start: () => ipcRenderer.invoke('terminalMirror:start'),
    painted: (id) => ipcRenderer.send('terminalMirror:painted', id),
    onUpdate: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, update: TerminalMirrorEvent): void =>
        callback(update)
      ipcRenderer.on('terminalMirror:update', listener)
      return () => ipcRenderer.removeListener('terminalMirror:update', listener)
    }
  } satisfies TerminalMirrorApi)
}
