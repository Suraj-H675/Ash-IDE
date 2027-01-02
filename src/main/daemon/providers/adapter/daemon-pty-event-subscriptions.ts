import type { DaemonPtyRouterDataEvent } from '../../protocol/daemon-pty-router-events'
import { removeDaemonListener } from '../../observability/daemon-listener-registry'
import { emitPtyListeners } from './daemon-pty-listener-emission'
import type { PtyIncarnationId } from '../../../../shared/terminal/pty/lifecycle/pty-incarnation'
import { DaemonPtySessionInventory } from './daemon-pty-session-inventory'
import { sameEndpointIdentity } from '../../endpoint/identity/daemon-endpoint-incarnation'
import {
  CLEAN_DISCONNECT_PROTOCOL_VERSION,
  PROTOCOL_VERSION
} from '../../protocol/daemon-protocol-version'
import type { ListSessionsResult, ShutdownIfIdleResult } from '../../protocol/daemon-rpc-contract'
import type { DaemonIdleRetirementResult } from './daemon-pty-runtime-state'
import type { PtyBackgroundStreamEvent } from '../../../providers/pty-provider-contract'
import { readDaemonWslQuitCwds } from '../wsl/daemon-wsl-sleep-cwd'

export abstract class DaemonPtyEventSubscriptions extends DaemonPtySessionInventory {
  onData(callback: (payload: DaemonPtyRouterDataEvent) => void): () => void {
    this.dataListeners.push(callback)
    return () => removeDaemonListener(this.dataListeners, callback)
  }

  onBackgroundStreamEvent(callback: (payload: PtyBackgroundStreamEvent) => void): () => void {
    this.backgroundStreamListeners.push(callback)
    return () => removeDaemonListener(this.backgroundStreamListeners, callback)
  }

  onReplay(_callback: (payload: { id: string; data: string }) => void): () => void {
    return () => {}
  }

  onExit(
    callback: (payload: { id: string; code: number; incarnationId?: PtyIncarnationId }) => void
  ): () => void {
    this.exitListeners.push(callback)
    return () => removeDaemonListener(this.exitListeners, callback)
  }

  onWriteUnavailable(callback: (payload: { id: string }) => void): () => void {
    this.writeUnavailableListeners.push(callback)
    return () => removeDaemonListener(this.writeUnavailableListeners, callback)
  }

  protected emitWriteUnavailable(id: string): void {
    emitPtyListeners(this.writeUnavailableListeners, (listener) => {
      try {
        listener({ id })
      } catch (error) {
        // Renderer notification failure must not cancel recovery or erase write evidence.
        console.warn('[daemon] Write unavailable listener failed:', error)
      }
    })
  }

  dispose(): void {
    this.respawnAdoptionClosed = true
    this.sessionsAwaitingDaemonRecovery.clear()
    this.writeRecoveryAttempted = false
    this.releasePendingRespawnAdoptionLease()
    this.stopCheckpointTimer()
    this.dirtySessionVersions.clear()
    this.lastFullCheckpointAt.clear()
    this.sessionsNeedingFullCheckpoint.clear()
    this.sessionsNeedingLiveCheckpoint.clear()
    this.sessionsNeedingContinuityCheckpoint.clear()
    this.overlayDeadlineWarnedSessionIds.clear()
    this.periodicDeadlineWarnedSessionIds.clear()
    this.nonFinalAdmissionDeniedSessionIds.clear()
    this.coldRestoreCache.clear()
    this.wslDistrosBySessionId.clear()
    this.wslPaneKeysBySessionId.clear()
    this.pausedProducerSessionIds.clear()
    this.producerResumesOwedOnReconnect.clear()
    this.auditObservationListeners.length = 0
    this.identityChangeListeners.length = 0
    this.removeEventListener?.()
    this.removeEventListener = null
    // Daemon-side teardown writes final checkpoints; adapter disposal marks history ended to prevent false restores.
    if (this.historyManager) {
      void this.historyManager
        .dispose()
        .catch((err) => console.warn('[history] dispose failed:', err))
    }
    this.client.disconnect()
  }

  async establishLifecycleLease(): Promise<void> {
    if (this.protocolVersion < CLEAN_DISCONNECT_PROTOCOL_VERSION) {
      return
    }
    // An authenticated pair cancels adoption timeout and lets even an unused adapter retire its empty daemon.
    await this.client.ensureConnected()
    this.recordAuthenticatedIdentity()
  }

  async requestIdleRetirement(): Promise<DaemonIdleRetirementResult> {
    if (this.protocolVersion < CLEAN_DISCONNECT_PROTOCOL_VERSION) {
      return { state: 'unsupported' }
    }
    if (this.idleRetirementState === 'retiring') {
      return { state: 'retiring' }
    }
    if (this.idleRetirementPromise) {
      return this.idleRetirementPromise
    }
    if (
      this.disconnectOnlyPromise ||
      (this.respawnAdoptionClosed && this.idleRetirementState === 'open')
    ) {
      return { state: 'unverifiable' }
    }
    this.idleRetirementAdmissionClosed = true
    this.respawnAdoptionClosed = true
    this.idleRetirementState = 'checking'
    const request = this.finishIdleRetirementRequest().finally(() => {
      if (this.idleRetirementPromise === request) {
        this.idleRetirementPromise = null
      }
    })
    this.idleRetirementPromise = request
    return request
  }

  private async finishIdleRetirementRequest(): Promise<DaemonIdleRetirementResult> {
    try {
      await this.client.ensureConnected()
    } catch {
      // No retirement RPC was sent; reopen this adapter's admission.
      this.reopenAfterRefusedIdleRetirement()
      return { state: 'unverifiable' }
    }
    try {
      const result = await this.client.request<ShutdownIfIdleResult>('shutdownIfIdle', undefined)
      if (result.retiring) {
        this.idleRetirementState = 'retiring'
        return { state: 'retiring' }
      }
      let liveSessions: number | null = null
      try {
        const inventory = await this.client.request<ListSessionsResult>('listSessions', undefined)
        liveSessions = inventory.sessions.filter((session) => session.isAlive).length
      } catch {
        liveSessions = null
      }
      this.reopenAfterRefusedIdleRetirement()
      return {
        state: 'busy',
        liveSessions,
        admissionReopened: true
      }
    } catch {
      // The daemon may have accepted before contact was lost; keep admission and respawn fenced.
      this.idleRetirementState = 'unverifiable'
      return { state: 'unverifiable' }
    }
  }

  /** True once this daemon accepted idle retirement: it is leaving and never serves again. */
  hasRetiredForIdle(): boolean {
    return this.idleRetirementState === 'retiring'
  }

  /** Whether an idle-retirement attempt still refuses new terminals here. */
  isIdleRetirementAdmissionClosed(): boolean {
    return this.idleRetirementAdmissionClosed
  }

  /** Reopens admission an idle-retirement attempt fenced without retiring the daemon. */
  releaseIdleRetirementFence(): void {
    // An unverifiable attempt may have been accepted, so it stays fenced like a retiring one.
    if (
      this.idleRetirementState !== 'retiring' &&
      this.idleRetirementState !== 'unverifiable' &&
      !this.idleRetirementPromise
    ) {
      this.reopenAfterRefusedIdleRetirement()
    }
  }

  private wslBridgePanesForQuit(): { sessionId: string; paneKey: string; wslDistro: string }[] {
    return [...this.activeSessionIds].flatMap((sessionId) => {
      const wslDistro = this.wslDistrosBySessionId.get(sessionId)
      const paneKey = this.wslPaneKeysBySessionId.get(sessionId)
      return wslDistro && paneKey ? [{ sessionId, paneKey, wslDistro }] : []
    })
  }

  private reopenAfterRefusedIdleRetirement(): void {
    this.idleRetirementState = 'open'
    this.idleRetirementAdmissionClosed = false
    this.respawnAdoptionClosed = false
  }

  private isQuiescentForCompleteQuit(): boolean {
    return (
      this.activeSessionIds.size === 0 &&
      this.dirtySessionVersions.size === 0 &&
      this.pendingSpawnOperationsBySessionId.size === 0 &&
      this.pendingClaimSpawnOperations.size === 0 &&
      this.historySpawnLocks.size === 0 &&
      this.keepHistoryShutdowns.size === 0 &&
      this.checkpointInFlight === null &&
      this.checkpointQueue.isIdle() &&
      this.nonFinalCheckpointAdmissionSessionIds.size === 0 &&
      this.sessionsNeedingFullCheckpoint.size === 0 &&
      this.sessionsNeedingLiveCheckpoint.size === 0 &&
      this.sessionsNeedingContinuityCheckpoint.size === 0 &&
      this.sessionsAwaitingDaemonRecovery.size === 0 &&
      this.pausedProducerSessionIds.size === 0 &&
      this.producerResumesOwedOnReconnect.size === 0 &&
      this.sleepRestoreSessionIds.size === 0 &&
      this.coldRestoreCache.byteSize === 0 &&
      this.respawnPromise === null &&
      this.staleBundleReplacementPromise === null &&
      this.writeRecoveryPromise === null &&
      this.pendingRespawnAdoptionRelease === null &&
      (!this.historyManager || this.historyManager.isQuiescentForIdleRetirement())
    )
  }

  /** Capture the exact authenticated pair before the desktop's final zero-session census. */
  captureCompleteQuitIdleAuthorization(): (() => boolean) | null {
    if (
      this.protocolVersion !== PROTOCOL_VERSION ||
      this.respawnAdoptionClosed ||
      this.idleRetirementAdmissionClosed ||
      this.disconnectOnlyPromise ||
      !this.isQuiescentForCompleteQuit()
    ) {
      return null
    }
    const client = this.client
    const identity = client.getDaemonIdentity()
    const samePair = client.captureConnectedPair()
    if (!identity || !samePair) {
      return null
    }
    return () => {
      const current = client.getDaemonIdentity()
      return (
        this.client === client &&
        samePair() &&
        current !== null &&
        sameEndpointIdentity(identity, current)
      )
    }
  }

  // Checkpoint without marking history ended so a daemon crash after app quit remains recoverable.
  async disconnectOnly(
    options: { retireIdleIfCurrent?: (() => boolean) | null } = {}
  ): Promise<void> {
    if (!this.disconnectOnlyPromise) {
      // Teardown below clears recovery bookkeeping and releases adoption leases. None of
      // those mutations can serve as proof that a newly arrived obligation was settled.
      const retireIdle =
        options.retireIdleIfCurrent &&
        this.isQuiescentForCompleteQuit() &&
        options.retireIdleIfCurrent()
          ? options.retireIdleIfCurrent
          : null
      if (retireIdle) {
        this.idleRetirementAdmissionClosed = true
      }
      this.respawnAdoptionClosed = true
      this.sessionsAwaitingDaemonRecovery.clear()
      this.writeRecoveryAttempted = false
      this.releasePendingRespawnAdoptionLease()
      this.disconnectOnlyPromise = this.finishDisconnectOnly(
        [...this.keepHistoryShutdowns],
        retireIdle
      )
    }
    await this.disconnectOnlyPromise
  }

  protected async finishDisconnectOnly(
    keepHistoryShutdowns: Promise<void>[],
    retireIdle?: (() => boolean) | null
  ): Promise<void> {
    // Let admitted sleep shutdowns finish recovery and kill RPCs before disconnecting their client.
    const sleepOutcomes = await Promise.allSettled(keepHistoryShutdowns)
    this.respawnAdoptionClosed = true
    // Bridge bash reports no folder and the daemon outlives quit; a distro stopped before relaunch leaves only this read.
    const shellCwds = await readDaemonWslQuitCwds(
      this.wslBridgePanesForQuit(),
      this.quitWslCwdBudgetMs
    )
    // Await final checkpoints, including new sessions, before disconnect can reject their snapshot RPCs.
    await this.runExclusiveCheckpoint(
      async () => {
        for (const [id, cwd] of shellCwds) {
          this.probedShellCwds.set(id, cwd)
        }
        try {
          await this.checkpointAllSessions()
        } finally {
          for (const id of shellCwds.keys()) {
            this.probedShellCwds.delete(id)
          }
        }
      },
      { rescheduleDirty: false }
    )
    // Only this connected pair may ask the daemon to atomically retire itself. Never reconnect or
    // retry an ambiguous response; normal disconnect still preserves other clients and live PTYs.
    if (
      retireIdle &&
      this.protocolVersion === PROTOCOL_VERSION &&
      sleepOutcomes.every((outcome) => outcome.status === 'fulfilled') &&
      this.isQuiescentForCompleteQuit() &&
      retireIdle()
    ) {
      try {
        await this.client.request<ShutdownIfIdleResult>('shutdownIfIdle', undefined, 1_000)
      } catch {
        // A lost reply is not evidence that the daemon exited.
      }
    }
    this.dirtySessionVersions.clear()
    this.lastFullCheckpointAt.clear()
    this.coldRestoreCache.clear()
    this.wslDistrosBySessionId.clear()
    this.wslPaneKeysBySessionId.clear()
    // Daemon PTYs survive disconnect; resume producers so warm reattach does not wait for a pause failsafe.
    for (const id of this.pausedProducerSessionIds) {
      this.client.notify('resumePty', { sessionId: id })
    }
    this.pausedProducerSessionIds.clear()
    this.producerResumesOwedOnReconnect.clear()
    this.removeEventListener?.()
    this.removeEventListener = null
    this.client.disconnect()
  }
}
