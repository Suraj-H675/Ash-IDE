import type { ConnectPanePtySession } from './connect-pane-pty-session'
import type { SavedAgentReference } from '../../../../../shared/pane-attach-only-view'
import {
  awaitAgentStatusStartupSnapshot,
  isAgentStatusStartupSnapshotReady
} from '@/hooks/ipc-events/agent-status-startup-snapshot'

/** Layout-owner build: `afterMainStart` attaches to the terminal main just started for the pane. */
export type ReattachOptions = {
  afterMainStart?: true
  userAct?: true
  savedView?: { identity: SavedAgentReference; onUnavailable: () => void }
}

export function prepareDeferredSessionReattach(
  session: ConnectPanePtySession,
  options: ReattachOptions,
  connect: () => void
): void {
  void awaitReadiness(session, options, connect).catch((error: unknown) => {
    if (!session.disposed) {
      if (options.savedView) {
        options.savedView.onUnavailable()
        return
      }
      session.reportError(error instanceof Error ? error.message : String(error))
    }
  })
}

async function awaitReadiness(
  session: ConnectPanePtySession,
  options: ReattachOptions,
  connect: () => void
): Promise<void> {
  const generation = session.transportStreamGeneration
  let waitedForSnapshot = false
  if (
    !options.savedView &&
    !session.runtimeEnvironmentId &&
    !session.buildColdRestoreAgentResumeStartup() &&
    !isAgentStatusStartupSnapshotReady()
  ) {
    waitedForSnapshot = true
    await awaitAgentStatusStartupSnapshot()
  }
  if (
    session.disposed ||
    generation !== session.transportStreamGeneration ||
    (waitedForSnapshot &&
      session.deps.paneTransportsRef.current.get(session.pane.id) !== session.transport)
  ) {
    return
  }
  connect()
}
