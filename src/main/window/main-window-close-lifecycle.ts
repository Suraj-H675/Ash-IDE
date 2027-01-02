import { completeQuitAttempt } from '../startup/quit/complete-quit-attempt'
import { ipcMain, Menu, Notification, type BrowserWindow, type WebFrameMain } from 'electron'
import { QUIT_RENDERER_ACK_TIMEOUT_MS } from '../../shared/quit-teardown-deadline'
import type { WindowCloseRequest } from '../../shared/window-close-request'
import { translateMain } from '../i18n/main-i18n'
import type { Store } from '../persistence/loading-store/store'
import { resolveWindowCloseAction } from './window-close-decision'
import type { CreateMainWindowOptions } from './main-window-contracts'
import type { MainWindowFocusLifecycle } from './main-window-focus-lifecycle'
import type { MainWindowStateLifecycle } from './main-window-state-lifecycle'
import { syncTrafficLightPosition } from './main-window-visual-lifecycle'
import { consumeUserQuitWindowClose } from './user-quit-window-close'
import { resumeDashboardPopoutBoundsPersistence } from './dashboard-popout-window'

export const WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS = QUIT_RENDERER_ACK_TIMEOUT_MS

export function installMainWindowCloseLifecycle(args: {
  focus: MainWindowFocusLifecycle
  mainWindow: BrowserWindow
  opts?: CreateMainWindowOptions
  rendererWebContentsId: number
  state: MainWindowStateLifecycle
  store: Store | null
}): { dispose: () => void } {
  const { focus, mainWindow, opts, rendererWebContentsId, state, store } = args
  // Renderer confirms save/process guards through window:confirm-close.
  let windowCloseConfirmed = false
  const confirmCloseChannel = 'window:confirm-close'
  const cancelCloseChannel = 'window:cancel-close'
  const closeRequestReceivedChannel = 'window:close-request-received'
  let closeRequestSequence = 0
  let pendingClose: {
    request: WindowCloseRequest
    frame: WebFrameMain | null
    acknowledged: boolean
  } | null = null
  let quitRendererAckRequestId: number | null = null
  let quitRendererAckTimer: ReturnType<typeof setTimeout> | null = null
  const clearQuitRendererAckTimer = (): void => {
    quitRendererAckRequestId = null
    if (quitRendererAckTimer) {
      clearTimeout(quitRendererAckTimer)
      quitRendererAckTimer = null
    }
  }
  const armQuitRendererAckTimer = (requestId: number): void => {
    quitRendererAckRequestId = requestId
    if (quitRendererAckTimer) {
      return
    }
    // will-quit waits for window close; bound frozen-renderer acknowledgement so Quit remains usable.
    quitRendererAckTimer = setTimeout(() => {
      quitRendererAckTimer = null
      quitRendererAckRequestId = null
      pendingClose = null
      if (mainWindow.isDestroyed()) {
        return
      }
      console.warn('[window] Renderer did not acknowledge quit; destroying unresponsive window')
      state.freezeBoundsOnQuit()
      mainWindow.destroy()
    }, WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)
    quitRendererAckTimer.unref?.()
  }
  const onCloseRequestReceived = (
    event: Electron.IpcMainEvent,
    requestId: number,
    receiptId = requestId
  ): void => {
    if (pendingClose && isCurrentCloseReply(event, requestId)) {
      if (receiptId === requestId) {
        pendingClose.acknowledged = true
      }
      if (receiptId === quitRendererAckRequestId) {
        clearQuitRendererAckTimer()
      }
    }
  }
  const resumeAfterCloseVeto = (): void => {
    state.resumeBoundsPersistence()
    resumeDashboardPopoutBoundsPersistence()
    opts?.onQuitAborted?.()
  }

  const abortPendingClose = (): void => {
    completeQuitAttempt.revoke()
    pendingClose = null
    clearQuitRendererAckTimer()
    resumeAfterCloseVeto()
  }

  const requestRendererClose = (isQuitting: boolean, userQuit: boolean): void => {
    if (pendingClose) {
      if (isQuitting && !pendingClose.request.isQuitting) {
        // Do not upgrade an existing Close dialog into consent to Quit the app.
        resumeAfterCloseVeto()
        return
      }
      if (isQuitting || userQuit) {
        // Repeated Quit wants a liveness receipt, not a second Close dialog.
        const { requestId } = pendingClose.request
        if (quitRendererAckRequestId === null) {
          armQuitRendererAckTimer(++closeRequestSequence)
        }
        if (quitRendererAckRequestId !== requestId) {
          // Retry the original receipt if the observer missed it, without moving its deadline.
          mainWindow.webContents.send('window:close-receipt-requested', {
            requestId,
            receiptId: quitRendererAckRequestId
          })
        }
      }
      // App's close observer might not have mounted on the first send. Retry the ID, not the dialog.
      if (!pendingClose.acknowledged) {
        mainWindow.webContents.send('window:close-requested', pendingClose.request)
      }
      return
    }
    const request: WindowCloseRequest = { isQuitting, requestId: ++closeRequestSequence }
    pendingClose = {
      request,
      frame: mainWindow.webContents.mainFrame ?? null,
      acknowledged: false
    }
    if (isQuitting || userQuit) {
      armQuitRendererAckTimer(request.requestId)
    }
    // App owns this subscription even before a workspace exists.
    completeQuitAttempt.requestClose(mainWindow, pendingClose.frame, request.requestId)
    mainWindow.webContents.send('window:close-requested', request)
  }

  function isCurrentCloseReply(event: Electron.IpcMainEvent, requestId: unknown): boolean {
    const frame = pendingClose?.frame
    return Boolean(
      frame &&
      requestId === pendingClose?.request.requestId &&
      !mainWindow.isDestroyed() &&
      event.sender.id === rendererWebContentsId &&
      event.sender === mainWindow.webContents &&
      event.senderFrame === frame &&
      event.sender.mainFrame === frame &&
      !frame.detached &&
      !focus.isRendererProcessGone()
    )
  }

  const retireDocumentClose = (): void => {
    completeQuitAttempt.revoke()
    if (pendingClose) {
      abortPendingClose()
    }
  }
  // Committed top-level navigation excludes in-page changes. A replacement must ask again.
  mainWindow.webContents.on('did-navigate', retireDocumentClose)
  mainWindow.webContents.on('render-process-gone', () => completeQuitAttempt.revoke())
  mainWindow.on('session-end', () => completeQuitAttempt.revoke())
  mainWindow.on('closed', () => completeQuitAttempt.windowClosed(mainWindow))

  // Windows tray minimization owns close when enabled; callers must skip their normal close path.
  const hideToTrayIfEnabled = (): boolean => {
    const isRendererCrashed = mainWindow.webContents.isCrashed?.() ?? false
    if (
      process.platform !== 'win32' ||
      focus.isRendererProcessGone() ||
      isRendererCrashed ||
      opts?.getIsQuitting?.() === true ||
      store?.getSettings().minimizeToTrayOnClose !== true
    ) {
      return false
    }
    mainWindow.hide()
    // Persist the one-time tray notice so later minimize actions stay quiet.
    if (store.getUI().trayMinimizeNoticeShown !== true) {
      try {
        new Notification({
          title: 'Orca',
          body: translateMain(
            'tray.minimizeNotice.body',
            'Orca is still running in the system tray'
          )
        }).show()
      } catch {
        // Notification is best-effort — never block hiding the window.
      }
      store.updateUI({ trayMinimizeNoticeShown: true })
    }
    return true
  }

  mainWindow.on('close', (e) => {
    const userQuitClose = consumeUserQuitWindowClose(mainWindow)
    // Alt+F4/programmatic closes need the same tray guard as the custom X.
    if (!windowCloseConfirmed && !userQuitClose && hideToTrayIfEnabled()) {
      e.preventDefault()
      return
    }
    const isRendererCrashed = mainWindow.webContents.isCrashed?.() ?? false
    // Only gone/crashed renderers can bypass confirmation; hung-but-live renderers must answer (#5787).
    const closeAction = resolveWindowCloseAction({
      windowCloseConfirmed,
      rendererProcessGone: focus.isRendererProcessGone(),
      isRendererCrashed
    })
    if (closeAction !== 'request-confirmation') {
      // Confirmed close reenters here; truly gone renderers cannot answer and must remain closable.
      if (closeAction === 'allow-confirmed') {
        completeQuitAttempt.allowConfirmedClose(mainWindow)
        windowCloseConfirmed = false
      } else {
        completeQuitAttempt.revoke()
      }
      pendingClose = null
      clearQuitRendererAckTimer()
      // Freeze remembered bounds before teardown resize/move/unmaximize events can overwrite them.
      state.freezeBoundsOnQuit(closeAction === 'allow-confirmed')
      return
    }
    e.preventDefault()
    // User Quit on serve closes windows without quitting the host; still bound frozen-renderer acknowledgement.
    requestRendererClose(opts?.getIsQuitting?.() ?? false, userQuitClose)
  })
  mainWindow.webContents.on('will-prevent-unload', () => {
    completeQuitAttempt.revoke()
    // While our Close is only a dialog, a separate Reload can hit beforeunload.
    // No native Close has been accepted yet; keep the renderer's exact dialog request.
    if (!pendingClose) {
      abortPendingClose()
    }
    mainWindow.webContents.send('window:unload-prevented')
  })

  const onConfirmClose = (event: Electron.IpcMainEvent, requestId: unknown): void => {
    if (!pendingClose || !isCurrentCloseReply(event, requestId)) {
      return
    }
    completeQuitAttempt.confirmClose(mainWindow, pendingClose.frame, pendingClose.request.requestId)
    pendingClose = null
    clearQuitRendererAckTimer()
    windowCloseConfirmed = true
    mainWindow.close()
  }

  const onCancelClose = (event: Electron.IpcMainEvent, requestId: unknown): void => {
    if (isCurrentCloseReply(event, requestId)) {
      abortPendingClose()
    }
  }
  const trafficLightChannel = 'ui:sync-traffic-lights'
  const onSyncTrafficLights = (_event: Electron.IpcMainEvent, zoomFactor: number): void => {
    syncTrafficLightPosition(mainWindow, zoomFactor)
  }
  ipcMain.on(trafficLightChannel, onSyncTrafficLights)

  // Custom Windows/Linux controls replace hidden native titlebar buttons.
  const minimizeChannel = 'window:minimize'
  const onMinimize = (): void => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.minimize()
    }
  }
  const maximizeChannel = 'window:maximize'
  const onMaximize = (): void => {
    if (mainWindow.isDestroyed()) {
      return
    }
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  }
  // Windows close from IPC can misfire; send the renderer close request directly.
  const requestCloseChannel = 'window:request-close'
  const onRequestClose = (): void => {
    if (mainWindow.isDestroyed()) {
      return
    }
    // Custom X bypasses native close; apply the tray guard here too.
    if (hideToTrayIfEnabled()) {
      return
    }
    requestRendererClose(opts?.getIsQuitting?.() ?? false, false)
  }
  // Custom titlebar menu replaces Alt reveal of the hidden Windows/Linux menu.
  const popupMenuChannel = 'menu:popup'
  const onPopupMenu = (): void => {
    Menu.getApplicationMenu()?.popup({ window: mainWindow })
  }
  // Controls mount after the first maximize event; expose current state for their initial icon.
  const isMaximizedChannel = 'window:isMaximized'
  const onIsMaximized = (): boolean => {
    return !mainWindow.isDestroyed() && mainWindow.isMaximized()
  }
  ipcMain.on(minimizeChannel, onMinimize)
  ipcMain.on(maximizeChannel, onMaximize)
  ipcMain.on(requestCloseChannel, onRequestClose)
  ipcMain.on(popupMenuChannel, onPopupMenu)
  ipcMain.handle(isMaximizedChannel, onIsMaximized)

  ipcMain.on(confirmCloseChannel, onConfirmClose)
  ipcMain.on(cancelCloseChannel, onCancelClose)
  ipcMain.on(closeRequestReceivedChannel, onCloseRequestReceived)

  const dispose = (): void => {
    pendingClose = null
    clearQuitRendererAckTimer()
    ipcMain.removeListener(trafficLightChannel, onSyncTrafficLights)
    ipcMain.removeListener(minimizeChannel, onMinimize)
    ipcMain.removeListener(maximizeChannel, onMaximize)
    ipcMain.removeListener(requestCloseChannel, onRequestClose)
    ipcMain.removeListener(popupMenuChannel, onPopupMenu)
    ipcMain.removeHandler(isMaximizedChannel)
    ipcMain.removeListener(confirmCloseChannel, onConfirmClose)
    ipcMain.removeListener(cancelCloseChannel, onCancelClose)
    ipcMain.removeListener(closeRequestReceivedChannel, onCloseRequestReceived)
  }
  return { dispose }
}
