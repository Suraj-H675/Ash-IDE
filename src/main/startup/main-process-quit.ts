import { killWslChannelsInCloseGrace } from '../wsl/execution/wsl-command-channel'
import { markHostShuttingDown } from './quit/host-shutdown-state'
import { isSystemSessionEnding } from '../crash-reporting/expected-teardown-state'
import { completeQuitAttempt } from './quit/complete-quit-attempt'
import { app, BrowserWindow, type Event } from 'electron'
import { closeAllWatchers } from '../ipc/filesystem/watchers/filesystem-watcher-shutdown'
import { disposeWorktreeBaseDirectoryWatchers } from '../ipc/worktrees/creation/worktree-base-directory-watcher'
import { stopFolderRepoGitUpgradeWatch } from '../ipc/folder-repo-git-upgrade'
import { killAllPty } from '../ipc/pty/kill-all'
import {
  disconnectDaemon,
  shutdownDaemon
} from '../daemon/providers/lifecycle/daemon-provider-state'
import { beginSshShutdown } from '../ipc/ssh/ssh-shutdown-drain'
import { agentHookServer } from '../agent-hooks/server'
import { wslHookRelayManager } from '../agent-hooks/wsl-hook-relay-manager'
import { stopStructuredAgentSessionRuntime } from '../runtime/agent-session/structured-agent-session-runtime'
import { setStructuredAgentSessionTeardownTrigger } from '../runtime/agent-session/structured-agent-session-runtime-teardown'
import { awaitRuntimeFileWatcherUnsubscribes } from '../runtime/files/watch/file-watcher-leases'
import { clearRuntimeMetadataIfOwned } from '../runtime/rpc/server/runtime-metadata'
import { shutdownPairedRuntimeBrowserClientHosts } from '../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-runtime'
import { disposeDesktopBrowserBridge } from '../ipc/browser/desktop-browser-bridge-wiring'
import { browserManager } from '../browser/browser-manager'
import { stopCodexStateDbBackfillRecoveries } from '../codex/history/index/codex-state-db-backfill-recovery'
import { stopCodexAccountSessionBridges } from '../codex/history/bridges/codex-account-session-bridge'
import { awaitPackedRefsLockRelease } from '../git/refs/maintenance/local-repo-ref-maintenance'
import { stopBackgroundWorktreeRemovals } from '../workspaces/removal/worktree-background-removal'
import { settleTeardownWithinDeadline, settleWithinMs } from './quit/quit-teardown-deadline'
import { quitTeardownStartGate } from './quit/quit-teardown-start-gate'
import { setUnreadDockBadgeCount } from '../dock/unread-badge'
import { destroySystemTray } from '../tray/system-tray'
import { shutdownTelemetry } from '../telemetry/client'
import { shutdownObservability } from '../observability/index'
import { stopTccPromptNotice } from '../macos-permissions/macos-tcc-prompt-notice'
import { cancelHistoryGc } from '../pty/history/terminal-history-gc'
import { shouldQuitWhenAllWindowsClosed } from './window-all-closed-quit-policy'
import { desktopConnectorCloud } from './main-process-connector-startup'
import { mainProcessState as state } from './main-process-state'
import { isDevParentShutdownRequested } from './configure-process'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { flushUnsavedCloudSessions } from '../orca-profiles/profile-cloud-session-owner'

// First will-quit pass awaits teardown; the re-fired pass must exit without starting writes again.
let daemonDisconnectDone = false
let watcherShutdownPromise: Promise<void> | null = null
// Allow pack-refs time to terminate and unlink its lock.
const REF_MAINTENANCE_QUIT_DEADLINE_MS = 2_000

function shutdownWatchersOnce(): Promise<void> {
  if (state.watcherShutdownDone) {
    return Promise.resolve()
  }
  if (!watcherShutdownPromise) {
    // Await native watcher unsubscribe before Node environment teardown.
    stopFolderRepoGitUpgradeWatch()
    watcherShutdownPromise = Promise.allSettled([
      closeAllWatchers(),
      disposeWorktreeBaseDirectoryWatchers()
    ])
      .then((results) => {
        for (const result of results) {
          if (result.status === 'rejected') {
            console.error('[filesystem-watcher] shutdown failed:', result.reason)
          }
        }
      })
      .then(() => {
        state.watcherShutdownDone = true
      })
  }
  return watcherShutdownPromise
}

function installBeforeQuitHandler(): void {
  app.on('before-quit', (event: Event) => {
    completeQuitAttempt.beforeQuit(event.defaultPrevented)
    if (event.defaultPrevented) {
      return
    }
    state.isQuitting = true
    flushUnsavedCloudSessions()
    // Beforeunload may veto; wait for ref locks now but uninstall only after committed quit. isQuitting already blocks new attempts.
    state.repoMaintenanceShutdown = awaitPackedRefsLockRelease()
  })
}

function installWillQuitHandler(): void {
  app.on('will-quit', (event: Event) => {
    // The second pass must not start fresh writes that process exit would interrupt.
    if (daemonDisconnectDone) {
      return
    }
    // Prevent exit before awaiting work. Synchronous network-profile writes would block the same thread as their deadline timer (#9447).
    if (!quitTeardownStartGate.tryStart(event)) {
      return
    }
    const retireIdleDaemon = completeQuitAttempt.consumeCommittedQuit()
    // Window unload handlers can still veto before will-quit. Do not tear down
    // runtime services during that earlier, reversible phase.
    desktopConnectorCloud()?.fence()
    state.unsubscribeAgentAwakeStatusChanges?.()
    state.unsubscribeAgentAwakeStatusChanges = null
    state.agentAwakeService?.dispose()
    state.agentAwakeService = null
    state.rateLimits?.stop()
    cancelHistoryGc()

    // Include pane grids still inside their write burst in final save.
    const paneGridFlush = state.runtime?.flushPaneGrids() ?? null
    markHostShuttingDown()
    state.unsubscribeSystemResumeBroadcast?.()
    state.unsubscribeSystemResumeBroadcast = null
    // Keep log-stream diagnostics alive through renderer quit vetoes.
    stopTccPromptNotice()
    // Remove the Windows tray icon only after renderer vetoes are past.
    destroySystemTray()
    // Final stats flush closes working sessions synchronously; quit supplies no terminating hook to preserve their duration.
    const codexBackfillRecoveryShutdown = stopCodexStateDbBackfillRecoveries()
    stopCodexAccountSessionBridges()
    setStructuredAgentSessionTeardownTrigger('quit')
    const structuredAgentSessionShutdown = stopStructuredAgentSessionRuntime()
    setUnreadDockBadgeCount(0)
    // Wait briefly for ref maintenance instead of killing mid-prune and stranding its lock; an orphan can finish safely.
    const refMaintenanceShutdown = settleWithinMs(
      Promise.all([state.repoMaintenanceShutdown, state.uninstallRepoMaintenanceIdleGate?.()]).then(
        () => {}
      ),
      REF_MAINTENANCE_QUIT_DEADLINE_MS
    ).then(() => {})
    state.uninstallRepoMaintenanceIdleGate = null
    // Deletes may take minutes; stop now and let durable records resume them next launch.
    stopBackgroundWorktreeRemovals()
    // Chat teardown reads background work afterward; clearing status loses subagent/command-only resume offers.
    agentHookServer.stop({ keepStatus: true })
    // Provider-global hook configuration is not owned by Ash. Closing Ash
    // must leave Grok and every other provider's hooks unchanged on Windows.
    // Dispose relay timers and wsl.exe children explicitly rather than rely on pipe teardown.
    wslHookRelayManager.disposeAll()
    // A closed WSL-host channel still in its EOF grace must not outlive the app.
    killWslChannelsInCloseGrace()
    const statsFlush = state.stats?.flushAsync() ?? Promise.resolve()
    // Await per-session close children so browser daemons cannot retain ports/state after quit (#16367); retire headless owners first to avoid duplicate fanout.
    const browserShutdown = (async (): Promise<void> => {
      await state.runtime?.getInstalledOffscreenBrowserBackend()?.destroyAll?.()
      await state.runtime?.getAgentBrowserBridge()?.destroyAllSessions()
    })()
    // Local SSH browser routes own loopback listeners and ssh -N -D children that must not outlive the app (P2-4).
    const localSshRouteShutdown =
      import('../browser/routing/local-host-partitions/local-ssh-browser-route')
        .then((routes) => routes.closeAllLocalSshBrowserRoutes())
        .catch(() => {})
    browserManager.setBrowserGuestStateChangedListener(null)
    browserManager.setOffscreenTabOpener(null)
    const emulatorShutdown =
      state.runtime?.getEmulatorBridge()?.destroyAllSessions() ?? Promise.resolve()
    const finalStore = state.store
    const beginSshShutdownAndFinalSave = () => {
      // Mark SSH leases detached synchronously immediately before final flush; no await may separate mutation from save.
      const sshShutdown = beginSshShutdown()
      killAllPty()
      const watcherShutdown = shutdownWatchersOnce()
      const storeFlush = (async () => {
        if (!finalStore) {
          return
        }
        try {
          await finalStore.flushFinalOrThrowAsync()
          await finalStore.freezeWritesAsync()
          state.profileStateAdmission?.release()
          state.profileStateAdmission = undefined
        } catch (error) {
          console.error('[persistence] Failed to finalize profile state:', error)
        }
      })()
      return { sshShutdown, watcherShutdown, storeFlush }
    }
    // Flush pending pane grids first (bounded at 1s); without one, begin final save synchronously.
    const finalSaves = paneGridFlush
      ? paneGridFlush.then(beginSshShutdownAndFinalSave)
      : beginSshShutdownAndFinalSave()
    const sshShutdown = Promise.resolve(finalSaves).then((saves) => saves.sshShutdown)
    const storeFlush = Promise.resolve(finalSaves).then((saves) => saves.storeFlush)
    const watcherShutdown = Promise.resolve(finalSaves).then((saves) => saves.watcherShutdown)
    // Capture queued usage writes before awaiting teardown or quit can lose the last enabled/scan snapshot.
    const usageCacheFlush = Promise.all([
      state.claudeUsage?.flush(),
      state.codexUsage?.flush(),
      state.openCodeUsage?.flush(),
      state.museUsage?.flush()
    ]).then(() => {})
    disposeDesktopBrowserBridge()
    const browserClientHostShutdown = shutdownPairedRuntimeBrowserClientHosts()
    // Capture ownership before awaits let other teardown paths clear runtime state.
    const ownedPid = process.pid
    const ownedRuntimeId = state.runtime?.getRuntimeId()
    const rpcStopAndClear = state.runtimeRpc
      ? state.runtimeRpc
          .stop()
          .then(() => awaitRuntimeFileWatcherUnsubscribes())
          .then(() => {
            if (ownedRuntimeId) {
              // Match the runtime writer's canonical metadata path, not late app.getPath.
              clearRuntimeMetadataIfOwned(getCanonicalUserDataPath(), ownedPid, ownedRuntimeId)
            }
          })
          .catch((error) => console.error('[runtime] Failed to stop local RPC transport:', error))
      : Promise.resolve()
    // After session and RPC teardown, which can still retire notifications; will-quit is past every veto.
    const notificationDismissalClose = Promise.allSettled([
      structuredAgentSessionShutdown,
      rpcStopAndClear
    ]).then(() => state.runtime?.closeNotificationDismissals())
    // Normal quits preserve the detached daemon for warm reattach; dev-parent death leaves its temporary profile ownerless.
    const daemonTeardown = isDevParentShutdownRequested()
      ? shutdownDaemon()
      : retireIdleDaemon &&
          process.platform === 'win32' &&
          !state.isServeMode &&
          !isSystemSessionEnding()
        ? retireIdleDaemon()
        : disconnectDaemon()
    // Bound unsettled transports and final writes so quit cannot hang (#9447). Failures still exit; atomic swaps preserve old files if the final debounce is lost.
    void settleTeardownWithinDeadline([
      { name: 'daemon', promise: daemonTeardown },
      { name: 'browser', promise: browserShutdown },
      { name: 'runtime-rpc', promise: rpcStopAndClear },
      { name: 'watchers', promise: watcherShutdown },
      { name: 'emulator', promise: emulatorShutdown },
      { name: 'browser-client-hosts', promise: browserClientHostShutdown },
      { name: 'local-ssh-browser-routes', promise: localSshRouteShutdown },
      { name: 'ssh', promise: sshShutdown },
      { name: 'ref-maintenance', promise: refMaintenanceShutdown },
      { name: 'codex-backfill-recovery', promise: codexBackfillRecoveryShutdown },
      { name: 'structured-agent-session', promise: structuredAgentSessionShutdown },
      { name: 'usage-cache', promise: usageCacheFlush },
      { name: 'notification-dismissals', promise: notificationDismissalClose },
      { name: 'stats', promise: statsFlush },
      { name: 'state', promise: storeFlush }
    ])
      .then((pendingTeardowns) => {
        if (pendingTeardowns.length > 0) {
          console.warn('[shutdown] Quit teardown deadline reached', { pendingTeardowns })
        }
      })
      .then(() => shutdownTelemetry())
      .then(() => shutdownObservability())
      .catch(() => {
        /* swallow — telemetry must never prevent app.quit() */
      })
      .then(() => {
        daemonDisconnectDone = true
        app.quit()
      })
  })
}

function installWindowAllClosedHandler(): void {
  app.on('window-all-closed', () => {
    // Keep serve RPC alive after disposable windows close; re-trigger macOS quit after renderer buffer-capture deferral.
    if (
      shouldQuitWhenAllWindowsClosed({
        platform: process.platform,
        isQuitting: state.isQuitting,
        isServeMode: state.isServeMode,
        hasOpenedMainWindow: state.hasOpenedMainWindow
      })
    ) {
      completeQuitAttempt.reissueAfterAllClosed(
        () => BrowserWindow.getAllWindows().length === 0,
        () => app.quit()
      )
    }
  })
}

export function installMainProcessQuitHandlers(): void {
  // app.exit skips Electron quit events; stop the log child on forced exits too.
  process.once('exit', stopTccPromptNotice)
  app.on('browser-window-created', () => completeQuitAttempt.revoke())
  installBeforeQuitHandler()
  installWillQuitHandler()
  installWindowAllClosedHandler()
}
