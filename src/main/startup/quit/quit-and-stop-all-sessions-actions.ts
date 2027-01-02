import {
  app,
  BrowserWindow,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
  type WebFrameMain
} from 'electron'
import { safelyRevealWindow } from '../../window/focus-existing-window'
import { mainProcessState as state } from '../main-process-state'
import {
  confirmQuitAndStopAllSessions,
  explainStopAllSessionsUnavailable
} from '../quit-and-stop-all-sessions-prompt'
import { isHoldingForNewerProtocolDaemon } from '../../daemon/providers/routing/daemon-newer-protocol-hold'
import {
  getDaemonProvider,
  prepareCompleteQuitDaemonRetirement
} from '../../daemon/providers/lifecycle/daemon-provider-state'
import { confirmNoDaemonSessionsRemain } from '../../ipc/pty/pty-management'
import { completeQuitAttempt, type QuitDocument } from './complete-quit-attempt'

export function createQuitAndStopAllSessionsActions({
  showMainWindowFromTray,
  quitFromSystemTray,
  showMessageBoxOnMainWindow,
  sendRequest
}: {
  showMainWindowFromTray: () => void
  quitFromSystemTray: () => void
  showMessageBoxOnMainWindow: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
  sendRequest: (durationMs: number) => boolean
}) {
  // Why bounded: a renderer that never pulls the request must not stop sessions on a later reload.
  const QUIT_AND_STOP_ALL_SESSIONS_REQUEST_TTL_MS = 30_000
  let quitAndStopAllSessionsConfirming = false
  // The renderer that consumed the request; only it may then ask main to quit.
  let stoppingAllSessionsWebContentsId: number | null = null
  let stoppingAllSessionsDocument: QuitDocument | null = null
  let pendingCompleteQuitDocument: QuitDocument | null = null

  /**
   * Quit Completely (app menu, tray): after confirmation the renderer runs Settings'
   * Kill all sessions, then asks main to quit. The renderer does the work because Kill all also
   * retires the tabs, so nothing reopens or resumes them on next launch.
   */
  function quitAndStopAllSessionsFromUserCommand(): void {
    // Why: under orca serve a user Quit only closes the windows (#15537), so this would never quit.
    if (state.isServeMode || quitAndStopAllSessionsConfirming) {
      return
    }
    quitAndStopAllSessionsConfirming = true
    // Why reveal first: the dialog is a sheet on this window, invisible while it is minimized or hidden.
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      showMainWindowFromTray()
    }
    const promptWindow = state.mainWindow
    const promptFrame =
      promptWindow && !promptWindow.isDestroyed() ? promptWindow.webContents.mainFrame : null
    const promptDocument =
      promptWindow && promptFrame && !promptFrame.detached
        ? completeQuitAttempt.captureDocument(promptWindow, promptFrame)
        : null
    // Why before asking: without a daemon provider (starting or failed) or with a newer version's daemon held,
    // Kill all can't list every session, so it would close every tab and then refuse.
    const ask: typeof confirmQuitAndStopAllSessions =
      getDaemonProvider() && !isHoldingForNewerProtocolDaemon()
        ? confirmQuitAndStopAllSessions
        : explainStopAllSessionsUnavailable
    void ask(showMessageBoxOnMainWindow)
      .then((confirmed) => {
        pendingCompleteQuitDocument = confirmed ? promptDocument : null
        if (confirmed && !sendRequest(QUIT_AND_STOP_ALL_SESSIONS_REQUEST_TTL_MS)) {
          console.warn(
            '[quit] Quit Completely confirmed, but no main window could take the request'
          )
        }
      })
      .catch((error) => console.error('[quit] Quit Completely failed:', error))
      .finally(() => {
        quitAndStopAllSessionsConfirming = false
      })
  }

  /** One-shot: true only for the renderer the confirmed request was sent to, before it expires. */
  function currentMainFrame(
    senderWebContentsId: number,
    frame: WebFrameMain | null | undefined
  ): BrowserWindow | null {
    const window = state.mainWindow
    return window &&
      !window.isDestroyed() &&
      window.webContents.id === senderWebContentsId &&
      frame &&
      !frame.detached &&
      window.webContents.mainFrame === frame
      ? window
      : null
  }

  function consumeQuitAndStopAllSessionsRequest(
    senderWebContentsId: number,
    senderFrame?: WebFrameMain | null
  ): boolean {
    const window = currentMainFrame(senderWebContentsId, senderFrame)
    if (senderFrame !== undefined && !window) {
      return false
    }
    const requested = state.pendingQuitAndStopAllSessions.matches(senderWebContentsId, {
      consume: true
    })
    if (requested) {
      stoppingAllSessionsWebContentsId = senderWebContentsId
      const pending = pendingCompleteQuitDocument
      pendingCompleteQuitDocument = null
      stoppingAllSessionsDocument =
        pending &&
        window &&
        senderFrame &&
        completeQuitAttempt.isCurrentDocument(pending, window, senderFrame)
          ? pending
          : null
    }
    return requested
  }

  /** The renderer that consumed the request stopped every session; quit unless the daemon still lists one. */
  async function quitAfterRendererStoppedAllSessions(
    senderWebContentsId: number,
    senderFrame?: WebFrameMain | null
  ): Promise<boolean> {
    if (stoppingAllSessionsWebContentsId !== senderWebContentsId) {
      return false
    }
    const document = stoppingAllSessionsDocument
    if (senderFrame !== undefined && !currentMainFrame(senderWebContentsId, senderFrame)) {
      return false
    }
    stoppingAllSessionsWebContentsId = null
    stoppingAllSessionsDocument = null
    const retire = document ? prepareCompleteQuitDaemonRetirement() : null
    if (!(await confirmNoDaemonSessionsRemain())) {
      console.warn('[quit] A terminal session is still listed after Kill all; staying open')
      return false
    }
    // Why reveal: the window may have been hidden while Kill all ran, and a quit-time save prompt must show.
    if (document) {
      const window = currentMainFrame(senderWebContentsId, senderFrame)
      if (
        !window ||
        !senderFrame ||
        !completeQuitAttempt.isCurrentDocument(document, window, senderFrame)
      ) {
        return false
      }
      if (
        retire &&
        process.platform === 'win32' &&
        !state.isServeMode &&
        !state.isQuitting &&
        BrowserWindow.getAllWindows().length === 1 &&
        BrowserWindow.getAllWindows()[0] === window
      ) {
        safelyRevealWindow(window)
        return completeQuitAttempt.begin(document, window, senderFrame, true, retire, () => {
          state.isQuitting = true
          app.quit()
        })
      }
    }
    quitFromSystemTray()
    return true
  }

  return {
    quitAndStopAllSessionsFromUserCommand,
    consumeQuitAndStopAllSessionsRequest,
    quitAfterRendererStoppedAllSessions
  }
}
