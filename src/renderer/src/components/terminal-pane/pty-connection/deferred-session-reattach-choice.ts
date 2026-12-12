import { isRemoteRuntimePtyId } from '../../../../../shared/remote-runtime/remote-runtime-pty-id'
import { agentProviderSessionsEqual } from '../../../../../shared/agent-session/lifecycle/agent-session-resume'
import { scheduleRuntimeGraphSync } from '@/runtime/sync-runtime-graph'
import { useAppStore } from '@/store'
import { showHistoryOnlyQuitPane } from '@/lib/pane-spawn-deferral-registry'
import { shouldGuardSavedAgentRestore } from '@/lib/sleeping-agent-pane-ownership'
import { ownsSavedAgentPty } from '../../../../../shared/pane-attach-only-view'
import { isWebTerminalSurfaceTabId } from '../../../../../shared/workspace-layout/terminal-surface-id'
import { getEagerPtyBufferHandle } from '../pty-dispatcher'

import {
  pendingSpawnByPaneKey,
  pendingSpawnGenerationByPaneKey,
  recordPtyConnectDiagnostic
} from './pty-connect-limits'
import { canRestorePairedParkedTerminal } from './paired-parked-terminal-restore'
import { isPtySessionIdOwnedByWorktree as isSessionOwnedByWorktree } from '../../../../../shared/terminal/pty/lifecycle/pty-session-id-format'
import {
  probeRestoredTerminal,
  startDeferredSessionReattachUnlessHiddenAgentResume
} from './hidden-agent-resume-deferral'
import { startDeferredSessionReattach } from './deferred-session-reattach-connect'

import type { ConnectPanePtySession } from './connect-pane-pty-session'

function keepSavedHistory(session: ConnectPanePtySession): void {
  // Do not erase existing screen contents or send queued input to a future terminal.
  session.transport.abandonPreconnectInput?.()
  session.waitTeardowns.push(showHistoryOnlyQuitPane(session.cacheKey, session.pane.terminal))
}

/** A liveness result is a prerequisite for trying the existing reattach path,
 * not proof of physical ownership. Never use a stale answer for a new pane. */
function probeSavedAgent(session: ConnectPanePtySession, id: string | null): void {
  if (!id || isRemoteRuntimePtyId(id)) {
    keepSavedHistory(session)
    return
  }
  const saved = useAppStore.getState().sleepingAgentSessionsByPaneKey[session.cacheKey]
  probeRestoredTerminal(session, id, (live) => {
    const state = useAppStore.getState()
    const current = state.sleepingAgentSessionsByPaneKey[session.cacheKey]
    if (!current || session.transport.getPtyId() || !shouldGuardSavedAgentRestore(current, state)) {
      return
    }
    const { worktreeId, tabId } = session.deps
    const tab = state.tabsByWorktree[worktreeId]?.find((item) => item.id === tabId)
    if (!tab || (tab.generation ?? 0) !== session.tabGeneration) {
      return
    }
    const layout = state.terminalLayoutsByTabId[tabId]
    // Heartbeats can replace a quit note while the same agent keeps running.
    if (
      live !== true ||
      !saved ||
      current.worktreeId !== worktreeId ||
      (current.tabId && current.tabId !== tabId) ||
      current.paneKey !== session.cacheKey ||
      current.agent !== saved.agent ||
      !agentProviderSessionsEqual(current.agent, current.providerSession, saved.providerSession) ||
      !ownsSavedAgentPty(layout, tab.ptyId, session.pane.leafId, id)
    ) {
      keepSavedHistory(session)
      return
    }
    startDeferredSessionReattach(session, id, {
      savedView: {
        identity: { agent: current.agent, providerSession: current.providerSession },
        onUnavailable: () => keepSavedHistory(session)
      }
    })
  })
}

export function runDeferredSessionReattachChoice(
  session: ConnectPanePtySession,
  whenUnavailable: 'history' | 'start' = 'start'
): void {
  // An explicit replacement owns its startup; saved recovery state must not substitute another agent.
  if (session.pendingReplacedPtyId) {
    session.startFreshSpawn()
    return
  }
  // Why: re-read session IDs here rather than at connect scheduling — cleanup during the caller's one-frame gap could otherwise reattach a dead session.
  const restoredPtyId =
    session.deps.restoredLeafId && session.deps.restoredPtyIdByLeafId
      ? (session.deps.restoredPtyIdByLeafId[session.deps.restoredLeafId] ?? null)
      : null
  const storeSnapshot = useAppStore.getState()
  const existingPtyId = storeSnapshot.tabsByWorktree[session.deps.worktreeId]?.find(
    (t) => t.id === session.deps.tabId
  )?.ptyId
  const layout = storeSnapshot.terminalLayoutsByTabId?.[session.deps.tabId]
  // Resolve the saved leaf before considering a tab fallback, pending launch
  // or eager buffer. Any of those could belong to a sibling.
  if (whenUnavailable === 'history') {
    const note = storeSnapshot.sleepingAgentSessionsByPaneKey[session.cacheKey]
    if (
      !layout?.root ||
      note?.worktreeId !== session.deps.worktreeId ||
      (note.tabId && note.tabId !== session.deps.tabId) ||
      note.paneKey !== session.cacheKey
    ) {
      keepSavedHistory(session)
      return
    }
    if (layout.root.type === 'split') {
      const exactTarget =
        restoredPtyId &&
        session.deps.restoredLeafId === session.pane.leafId &&
        isSessionOwnedByWorktree(restoredPtyId, session.deps.worktreeId) &&
        ownsSavedAgentPty(layout, existingPtyId, session.pane.leafId, restoredPtyId)
      probeSavedAgent(session, exactTarget ? restoredPtyId : null)
      return
    }
  }
  // Why: the host owns a mirrored tab's agent liveness and answers it at connect; a client note must not divert its start.
  const resumesFromSleepingNote =
    !isWebTerminalSurfaceTabId(session.deps.tabId) &&
    Boolean(session.getSleepingRecordForPane(storeSnapshot))

  // A sibling can own this PTY before its transport mounts. Neither the
  // tab fallback nor a stale mount-time hint outranks the current layout.
  const belongsToSibling = (id: string) =>
    layout?.root?.type === 'split' &&
    Object.entries(layout.ptyIdsByLeafId ?? {}).some(
      ([leaf, owner]) => leaf !== session.pane.leafId && owner === id
    )
  const tabFallbackPtyId =
    existingPtyId &&
    !belongsToSibling(existingPtyId) &&
    !Array.from(session.deps.paneTransportsRef.current.entries()).some(
      ([candidatePaneId, candidateTransport]) =>
        candidatePaneId !== session.pane.id && candidateTransport.getPtyId() === existingPtyId
    )
      ? existingPtyId
      : null

  const restoredSessionId = restoredPtyId && !belongsToSibling(restoredPtyId) ? restoredPtyId : null
  const sleptRemoteRuntimeSessionId =
    restoredSessionId && isRemoteRuntimePtyId(restoredSessionId) && resumesFromSleepingNote
      ? restoredSessionId
      : null
  const detachedLivePtyId =
    tabFallbackPtyId && !session.hadExistingPaneTransportAtConnect && !sleptRemoteRuntimeSessionId
      ? restoredSessionId
        ? restoredSessionId === tabFallbackPtyId
          ? restoredSessionId
          : null
        : tabFallbackPtyId
      : null
  const detachedRemoteLeafPtyId =
    restoredSessionId && isRemoteRuntimePtyId(restoredSessionId) && !resumesFromSleepingNote
      ? restoredSessionId
      : null
  const candidateReattachSessionId =
    restoredSessionId && restoredSessionId !== detachedLivePtyId
      ? restoredSessionId
      : detachedLivePtyId
  const runtimeHostPtyWakeHint =
    session.runtimeEnvironmentId &&
    candidateReattachSessionId &&
    !isRemoteRuntimePtyId(candidateReattachSessionId)
      ? candidateReattachSessionId
      : null
  const sleptRemoteColdRestoreStartup = sleptRemoteRuntimeSessionId
    ? session.buildColdRestoreAgentResumeStartup()
    : null
  if (sleptRemoteRuntimeSessionId && whenUnavailable === 'start') {
    session.syncPanePtyLayoutBinding(null)
    session.deps.clearTabPtyId(session.deps.tabId, sleptRemoteRuntimeSessionId)
  }
  const currentTabLivePtyIds = storeSnapshot.ptyIdsByTabId[session.deps.tabId] ?? []
  const candidateHasEagerBuffer = Boolean(
    candidateReattachSessionId &&
    !isRemoteRuntimePtyId(candidateReattachSessionId) &&
    getEagerPtyBufferHandle(candidateReattachSessionId)
  )
  // Adopt live eager PTYs via attach+replay; session connect with their non-session ID would orphan the agent behind a fresh shell.
  const eagerLivePtyId =
    candidateReattachSessionId &&
    candidateHasEagerBuffer &&
    currentTabLivePtyIds.includes(candidateReattachSessionId)
      ? candidateReattachSessionId
      : null
  // Reject stale cross-worktree PTY mappings after daemon restore so replay cannot paint another workspace’s terminal.
  const pairedParkedReattachSessionId =
    session.mountFollowsTerminalPark &&
    candidateReattachSessionId &&
    isRemoteRuntimePtyId(candidateReattachSessionId) &&
    canRestorePairedParkedTerminal(candidateReattachSessionId)
      ? candidateReattachSessionId
      : null
  const deferredReattachSessionId =
    runtimeHostPtyWakeHint ??
    pairedParkedReattachSessionId ??
    (candidateReattachSessionId &&
    !isRemoteRuntimePtyId(candidateReattachSessionId) &&
    !candidateHasEagerBuffer &&
    isSessionOwnedByWorktree(candidateReattachSessionId, session.deps.worktreeId)
      ? candidateReattachSessionId
      : null)
  recordPtyConnectDiagnostic(
    `pane=${session.pane.id} tab=${session.deps.tabId} restored=${restoredPtyId} existing=${existingPtyId} detached=${detachedRemoteLeafPtyId ?? detachedLivePtyId} reattach=${deferredReattachSessionId} hasTransport=${session.hadExistingPaneTransportAtConnect} pendingKey=${session.pendingSpawnKey}`
  )

  if (whenUnavailable === 'history' && candidateReattachSessionId && !eagerLivePtyId) {
    probeSavedAgent(session, deferredReattachSessionId)
    return
  }
  if (deferredReattachSessionId) {
    startDeferredSessionReattachUnlessHiddenAgentResume(session, deferredReattachSessionId)
  } else if (detachedRemoteLeafPtyId || detachedLivePtyId || eagerLivePtyId) {
    // Attach exact mirrored-leaf PTYs or adopt live eager agents; neither should spawn a replacement host tab.
    const attachPtyId = detachedRemoteLeafPtyId ?? detachedLivePtyId ?? eagerLivePtyId!
    recordPtyConnectDiagnostic(`pane=${session.pane.id} -> ATTACH detached=${attachPtyId}`)
    session.allowInitialIdleCacheSeed = false
    // Report synchronous attach failure and clear its stale binding before fresh spawn, or every remount retries the dead ID.
    try {
      session.clearPaneMode2031State()
      session.clearHiddenOutputRestoreState()
      const outputCallbacks = session.captureTransportOutputCallbacks(session.reportError, null)
      session.transport.attach({
        existingPtyId: attachPtyId,
        cols: session.cols,
        rows: session.rows,
        callbacks: outputCallbacks.callbacks
      })
      const attachedPtyId = session.transport.getPtyId() ?? attachPtyId
      session.bindActivePanePty(attachedPtyId, {
        updateTabPtyId: 'if-missing',
        sampleVisibleForegroundAgent: true
      })
      if (attachPtyId === eagerLivePtyId || isRemoteRuntimePtyId(attachedPtyId)) {
        session.registerPaneSerializerFor(attachedPtyId)
      }
    } catch (err) {
      session.reportError(err instanceof Error ? err.message : String(err))
      if (whenUnavailable === 'history') {
        keepSavedHistory(session)
        return
      }
      session.deps.clearTabPtyId(session.deps.tabId, attachPtyId)
      session.startFreshSpawn()
    }
  } else {
    session.allowInitialIdleCacheSeed = false
    const pendingSpawn = pendingSpawnByPaneKey.get(session.pendingSpawnKey)
    const pendingGeneration = pendingSpawnGenerationByPaneKey.get(session.pendingSpawnKey)
    const stale = pendingGeneration !== undefined && pendingGeneration !== session.tabGeneration
    // A remounted pane may still join its own in-flight start. A stale or failed
    // start does not authorize a second process for a saved agent.
    if (whenUnavailable === 'history' && (!pendingSpawn || stale)) {
      keepSavedHistory(session)
      return
    }
    if (pendingSpawn) {
      if (stale) {
        recordPtyConnectDiagnostic(`pane=${session.pane.id} -> STALE PENDING SPAWN`)
        session.startFreshSpawn()
        scheduleRuntimeGraphSync()
        return
      }
      recordPtyConnectDiagnostic(`pane=${session.pane.id} -> PENDING SPAWN`)
      void pendingSpawn
        .then((spawnedPtyId) => {
          if (session.disposed) {
            return
          }
          if (session.transport.getPtyId()) {
            return
          }
          if (!spawnedPtyId) {
            if (whenUnavailable === 'history') {
              keepSavedHistory(session)
              return
            }
            // StrictMode remount must respawn after an empty completed spawn promise instead of attaching to a dead surface.
            if (!isWebTerminalSurfaceTabId(session.deps.tabId)) {
              console.warn(
                `Pending PTY spawn for tab ${session.deps.tabId} resolved without a PTY id, retrying fresh spawn`
              )
            }
            if (sleptRemoteColdRestoreStartup || resumesFromSleepingNote) {
              session.startFreshColdRestoreAgentResume(sleptRemoteColdRestoreStartup ?? undefined)
            } else {
              session.startFreshSpawn()
            }
            return
          }
          session.clearPaneMode2031State()
          session.clearHiddenOutputRestoreState()
          const outputCallbacks = session.captureTransportOutputCallbacks(session.reportError, null)
          session.transport.attach({
            existingPtyId: spawnedPtyId,
            cols: session.cols,
            rows: session.rows,
            callbacks: outputCallbacks.callbacks
          })
          const attachedPtyId = session.transport.getPtyId() ?? spawnedPtyId
          // Why: this reuses a PTY spawned by an earlier mount, so no later spawn event will bind this remounted pane's DOM/container.
          session.bindActivePanePty(attachedPtyId, {
            updateTabPtyId: 'if-missing',
            sampleVisibleForegroundAgent: true
          })
        })
        .catch((err) => {
          session.reportError(err instanceof Error ? err.message : String(err))
        })
    } else {
      recordPtyConnectDiagnostic(`pane=${session.pane.id} -> FRESH SPAWN`)
      if (sleptRemoteColdRestoreStartup || resumesFromSleepingNote) {
        session.startFreshColdRestoreAgentResume(sleptRemoteColdRestoreStartup ?? undefined)
      } else {
        session.startFreshSpawn()
      }
    }
  }
  scheduleRuntimeGraphSync()
}
