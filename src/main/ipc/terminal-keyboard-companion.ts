import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host'
import { isCompanionKeyData } from '../../shared/terminal/replay/terminal-keyboard-companion'
import {
  startCompanionDocument,
  type CompanionDocument
} from './terminal-keyboard-companion-document'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { getLocalPtyProvider, resolvePtyExecutionHost } from './pty/provider/registry'
import { isValidPaneKey } from './pty/pane/key-state'
import { observeAcceptedLocalPtyResize } from './pty/delivery/local-pty-resize-observer'
import { ptySizes } from './pty/delivery/visibility-state'
import { abortWhenRendererGone } from './renderer-lifetime-abort'
import { isRegisteredWorkbenchMainFrameEvent } from './ui'
/** One Linux keyboard companion. Its open authority and input document never follow focus or a pane. */
export function registerTerminalKeyboardCompanionHandlers(runtime: OrcaRuntimeService): void {
  let active: BrowserWindow | undefined
  let opening = false
  let pending: { begin(event: IpcMainInvokeEvent): boolean } | undefined
  let document: CompanionDocument | undefined

  ipcMain.handle('keyboardCompanion:open', async (event, paneKey: unknown, expectedId: unknown) => {
    if (
      active ||
      opening ||
      process.platform !== 'linux' ||
      !isRegisteredWorkbenchMainFrameEvent(event) ||
      !isValidPaneKey(paneKey) ||
      typeof expectedId !== 'string' ||
      !expectedId ||
      expectedId.length > 4096
    ) {
      return false
    }
    const source = runtime.captureLocalTerminalMirrorSource(paneKey, expectedId)
    const provider = getLocalPtyProvider()
    if (
      !source ||
      !provider.captureKeyboardCompanion ||
      resolvePtyExecutionHost(expectedId) !== LOCAL_EXECUTION_HOST_ID
    ) {
      return false
    }
    const opener = abortWhenRendererGone(event.sender)
    // The workbench can resize while the daemon grant is in flight or while the
    // compositor maps the new window, before its document installs subscriptions.
    let earlyResize: ReturnType<typeof ptySizes.get>
    const stopWatchingEarlyResize = observeAcceptedLocalPtyResize(source.ptyId, () => {
      earlyResize = ptySizes.get(source.ptyId)
    })
    opening = true
    const grant = await provider
      .captureKeyboardCompanion(source.ptyId, source.incarnationId)
      .catch(() => null)
    opener.dispose()
    opening = false
    const currentSource = () =>
      source.isCurrent() &&
      getLocalPtyProvider() === provider &&
      resolvePtyExecutionHost(expectedId) === LOCAL_EXECUTION_HOST_ID &&
      grant?.isCurrent() === true
    if (
      !grant ||
      !currentSource() ||
      opener.signal.aborted ||
      !isRegisteredWorkbenchMainFrameEvent(event)
    ) {
      stopWatchingEarlyResize()
      return false
    }

    const path = join(__dirname, '../renderer/terminal-keyboard-companion.html')
    const dev = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
    const url = dev
      ? new URL('terminal-keyboard-companion.html', `${dev.replace(/\/$/, '')}/`).href
      : pathToFileURL(path).href
    const windowOptions: Electron.BrowserWindowConstructorOptions = {
      title: 'Ash IDE · Terminal keyboard companion',
      width: 820,
      height: 520,
      show: false,
      backgroundColor: '#111318',
      webPreferences: {
        preload: join(__dirname, 'terminal-keyboard-companion-preload.js'),
        partition: 'ash-terminal-keyboard-companion',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        devTools: false
      }
    }
    let surface: BrowserWindow
    try {
      surface = new BrowserWindow(windowOptions)
    } catch (error) {
      stopWatchingEarlyResize()
      throw error
    }
    active = surface
    const contents = surface.webContents
    surface.removeMenu()
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', (navigation) => navigation.preventDefault())
    contents.session.setPermissionRequestHandler((_sender, _permission, callback) =>
      callback(false)
    )
    contents.session.setPermissionCheckHandler(() => false)
    const retire = () => {
      if (!surface.isDestroyed()) {
        surface.destroy()
      }
    }
    surface.once('closed', () => {
      contents.off('render-process-gone', retire)
      document?.dispose()
      pending = undefined
      active = undefined
    })
    // Retire even before the renderer starts. A deliberate Open must validate a fresh document.
    surface.once('closed', stopWatchingEarlyResize)
    contents.once('render-process-gone', retire)
    surface.once('ready-to-show', () => surface.showInactive())
    pending = {
      begin(event) {
        const frame = event.senderFrame
        if (
          event.sender !== contents ||
          !frame ||
          frame.detached ||
          frame !== contents.mainFrame ||
          frame.url !== url ||
          !currentSource()
        ) {
          return false
        }
        pending = undefined
        surface.off('closed', stopWatchingEarlyResize)
        stopWatchingEarlyResize()
        document =
          startCompanionDocument(
            runtime,
            contents,
            frame,
            url,
            source,
            currentSource,
            grant,
            () => {
              document = undefined
            },
            earlyResize
          ) ?? undefined
        return document !== undefined
      }
    }
    void (dev ? surface.loadURL(url) : surface.loadFile(path)).catch(retire)
    return true
  })

  ipcMain.handle('keyboardCompanion:start', (event) => pending?.begin(event) ?? false)
  ipcMain.handle('keyboardCompanion:takeControl', (event) =>
    document?.matches(event) ? document.take() : false
  )
  ipcMain.handle('keyboardCompanion:key', (event, data: unknown) =>
    document?.matches(event) && isCompanionKeyData(data) ? document.key(data, event) : false
  )
  ipcMain.on('keyboardCompanion:painted', (event, id: unknown) => {
    if (document?.matches(event) && typeof id === 'number' && Number.isSafeInteger(id)) {
      document.painted(id)
    }
  })
  ipcMain.on('keyboardCompanion:releaseControl', (event) => {
    if (document?.matches(event)) {
      document.release()
    }
  })
}
