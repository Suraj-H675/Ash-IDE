import { contextBridge, ipcRenderer } from 'electron'
import type {
  TerminalCompanionEvent,
  TerminalKeyboardCompanionApi
} from '../shared/terminal/replay/terminal-keyboard-companion'

// The target stays in Main: no IDs, resize, clipboard or generic IPC.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('keyboardCompanion', {
    start: () => ipcRenderer.invoke('keyboardCompanion:start'),
    painted: (id) => ipcRenderer.send('keyboardCompanion:painted', id),
    takeControl: () => ipcRenderer.invoke('keyboardCompanion:takeControl'),
    releaseControl: () => ipcRenderer.send('keyboardCompanion:releaseControl'),
    key: (data) => ipcRenderer.invoke('keyboardCompanion:key', data),
    onUpdate(callback) {
      const listener = (_event: Electron.IpcRendererEvent, update: TerminalCompanionEvent) =>
        callback(update)
      ipcRenderer.on('keyboardCompanion:update', listener)
      return () => ipcRenderer.removeListener('keyboardCompanion:update', listener)
    }
  } satisfies TerminalKeyboardCompanionApi)
}
