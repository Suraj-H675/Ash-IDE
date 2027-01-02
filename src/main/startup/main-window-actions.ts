import {
  app,
  clipboard,
  dialog,
  type BrowserWindow,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
  type Tray,
  type WebContents
} from 'electron'
import { isNativeBrowserPopupWindow } from '../browser/guest-lifecycle/popups/native-browser-popup-windows'
import type { AppMenuQuitHandlers } from '../menu/app-menu-quit-item'
import type { createWebContentsTimedFlag } from './web-contents-timed-flag'
import { recordCrashBreadcrumb } from '../crash-reporting/crash-breadcrumb-store'
import { recordDurableCrashBreadcrumb } from '../crash-reporting/durable-crash-breadcrumb'
import {
  createSystemTray,
  setMacMenuBarIconVisible,
  type SystemTrayOptions
} from '../tray/system-tray'
import { focusExistingMainWindow, safelyRevealWindow } from '../window/focus-existing-window'
import { mainProcessState as state } from './main-process-state'
import { completeQuitAttempt } from './quit/complete-quit-attempt'
import { createQuitAndStopAllSessionsActions } from './quit/quit-and-stop-all-sessions-actions'
import { quitTeardownStartGate } from './quit/quit-teardown-start-gate'
import { getDashboardPopoutWindow } from '../window/dashboard-popout-window'
import { getWorkspaceSpaceWindow } from '../window/workspace-space-window'
import { markUserQuitWindowClose } from '../window/user-quit-window-close'
import { loadMainWindow } from '../window/createMainWindow'
import {
  describeInstallDirAclPoison,
  isBlockingInstallDirAclRepairInFlight
} from './windows-install-dir-acl-recovery'
import {
  presentRendererRecoveryPrompt,
  type RendererRecoveryPromptFailure
} from '../window/renderer-recovery-prompt'
import { probeRendererLaunchCapacity } from '../window/renderer-launch-failure-probe'

// Inject the opener to avoid an actions/lifecycle import cycle.
let openWindow: (options?: { revealOnDidFinishLoad?: boolean }) => BrowserWindow
export function setMainWindowOpener(
  opener: (options?: { revealOnDidFinishLoad?: boolean }) => BrowserWindow
): void {
  openWindow = opener
}

export function focusExistingWindow(): void {
  focusExistingMainWindow({
    app,
    getWindow: () => state.mainWindow,
    openWindow,
    // Repair rewrites renderer DACLs; second-click activation during a blank launch must wait for the gated opener.
    // A window opened after committed quit teardown binds to dying services and hangs the exit (#37625).
    canOpenWindow: () =>
      !isBlockingInstallDirAclRepairInFlight() && !quitTeardownStartGate.hasStarted(),
    warn: console.warn
  })
}

export function showMainWindowFromTray(): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    safelyRevealWindow(state.mainWindow)
    return
  }
  openWindow()
}

/** Shows the main window and sends it a one-shot intent, also queued for a renderer that mounts later. */
function sendOneShotToMainWindow(
  channel: string,
  pending: ReturnType<typeof createWebContentsTimedFlag>,
  durationMs: number
): boolean {
  showMainWindowFromTray()
  const targetWindow = state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : null
  if (!targetWindow) {
    return false
  }
  pending.mark(targetWindow.webContents.id, durationMs)
  targetWindow.webContents.send(channel)
  return true
}

export function openSettingsFromSystemMenu(): void {
  if (
    sendOneShotToMainWindow('ui:openSettings', state.pendingOpenSettings, Number.POSITIVE_INFINITY)
  ) {
    recordCrashBreadcrumb('settings_opened')
  }
}

/** On serve, user Quit closes desktop windows while paired clients keep the server (#15537); signals/supervisor/updates still quit the process. */
export function quitFromUserCommand(): void {
  completeQuitAttempt.revoke()
  if (state.isServeMode) {
    // Offscreen automation windows belong to the runtime and must survive desktop-window close.
    const workbench = state.mainWindow
    if (workbench && !workbench.isDestroyed()) {
      // Its closed event owns the secondary windows. Do not close them while Quit can still be vetoed.
      markUserQuitWindowClose(workbench)
      workbench.close()
    } else {
      getDashboardPopoutWindow()?.close()
    }
    return
  }
  state.isQuitting = true
  app.quit()
}

export function quitFromSystemTray(): void {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    showMainWindowFromTray()
  }
  quitFromUserCommand()
}

function showMessageBoxOnMainWindow(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  const window = state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : undefined
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
}

export const {
  quitAndStopAllSessionsFromUserCommand,
  consumeQuitAndStopAllSessionsRequest,
  quitAfterRendererStoppedAllSessions
} = createQuitAndStopAllSessionsActions({
  showMainWindowFromTray,
  quitFromSystemTray,
  showMessageBoxOnMainWindow,
  sendRequest: (durationMs) =>
    sendOneShotToMainWindow(
      'ui:quitAndStopAllSessions',
      state.pendingQuitAndStopAllSessions,
      durationMs
    )
})

export function getSystemTrayOptions(): SystemTrayOptions | null {
  const store = state.store
  if (!store) {
    return null
  }
  return {
    appIcon: store.getSettings().appIcon,
    isDevInstance: state.devInstanceIdentity?.isDev ?? false,
    devInstanceLabel: state.devInstanceIdentity?.devLabel ?? null,
    onOpen: showMainWindowFromTray,
    onOpenSettings: openSettingsFromSystemMenu,
    onQuit: quitFromSystemTray,
    ...(state.isServeMode
      ? {}
      : { onQuitAndStopAllSessions: quitAndStopAllSessionsFromUserCommand })
  }
}

export function getAppMenuQuitHandlers(): AppMenuQuitHandlers {
  return state.isServeMode
    ? { onQuit: quitFromUserCommand }
    : { onQuitAndStopAllSessions: quitAndStopAllSessionsFromUserCommand }
}

export function syncMacMenuBarIcon(showMenuBarIcon: boolean): Tray | null {
  if (process.platform !== 'darwin' || state.isServeMode) {
    return null
  }
  const options = getSystemTrayOptions()
  return options ? setMacMenuBarIconVisible(showMenuBarIcon, options) : null
}

export function createSystemTrayDeferred(
  window: BrowserWindow,
  onCreated?: () => void
): () => void {
  let trayCreated = false
  return () => {
    if (trayCreated || window.isDestroyed() || state.isQuitting || !state.store) {
      return
    }
    trayCreated = true
    if (process.platform === 'darwin') {
      if (syncMacMenuBarIcon(state.store.getSettings().showMenuBarIcon !== false)) {
        onCreated?.()
      }
      return
    }
    const options = getSystemTrayOptions()
    if (options && createSystemTray(options)) {
      onCreated?.()
    }
  }
}

function resolveMenuTargetRenderer(targetWindow?: BrowserWindow | null): WebContents | undefined {
  const invokingWindow = targetWindow && !targetWindow.isDestroyed() ? targetWindow : undefined
  const isCompanion =
    invokingWindow &&
    (invokingWindow === getDashboardPopoutWindow() || invokingWindow === getWorkspaceSpaceWindow())
  if (invokingWindow && !isCompanion && !isNativeBrowserPopupWindow(invokingWindow)) {
    return invokingWindow.webContents
  }
  const mainWindow = state.mainWindow
  if (!mainWindow || mainWindow.isDestroyed()) {
    return undefined
  }
  // Companion renderers do not mount the Help dialogs.
  if (isCompanion) {
    safelyRevealWindow(mainWindow)
  }
  return mainWindow.webContents
}

export function sendOpenFeatureTour(targetWindow?: BrowserWindow | null): void {
  resolveMenuTargetRenderer(targetWindow)?.send('ui:openFeatureTour')
}

export function sendOpenSetupGuide(targetWindow?: BrowserWindow | null): void {
  resolveMenuTargetRenderer(targetWindow)?.send('ui:openSetupGuide')
}

export function sendOpenCrashReport(targetWindow?: BrowserWindow | null): void {
  resolveMenuTargetRenderer(targetWindow)?.send('ui:openCrashReport')
}

// After automatic recovery stops, only main-process dialogs can offer retry/quit on a blank window.
export async function showRendererRecoveryPrompt(
  recentRecoveryCount: number,
  failure?: RendererRecoveryPromptFailure,
  retry?: () => void,
  availableCommitMB?: number
): Promise<void> {
  await presentRendererRecoveryPrompt({
    recentRecoveryCount,
    ...(failure ? { failure } : {}),
    ...(availableCommitMB === undefined ? {} : { availableCommitMB }),
    isQuitting: () => state.isQuitting,
    diagnose: describeInstallDirAclPoison,
    probeLaunchCapacity: () => probeRendererLaunchCapacity(),
    showMessageBox: showMessageBoxOnMainWindow,
    copyToClipboard: (text) => clipboard.writeText(text),
    reload: () => {
      if (!state.mainWindow || state.mainWindow.isDestroyed()) {
        return
      }
      recordDurableCrashBreadcrumb('renderer_recovery_manual_retry')
      // Keep the breaker open after manual retry; watchdog stalled retries so the default Reload cannot return users to a silent hang.
      if (retry) {
        retry()
        return
      }
      loadMainWindow(state.mainWindow)
    },
    quit: quitFromUserCommand
  })
}
