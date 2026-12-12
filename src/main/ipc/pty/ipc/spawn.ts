import { formatTerminalStartFailure } from '../../../../shared/terminal/pty/lifecycle/terminal-start-failure'
import { getPtyIpc } from '../pty-host-bindings'
import { runPtyIpcSpawn } from './spawn-run'
import type { PtySpawnIpcArgs, PtySpawnIpcDeps } from './spawn-types'
import { getConnectionExecutionHostId } from '../../../../shared/execution-host'
import { attachOnlyViewOf, attachViewAfterHiddenStart } from '../pane/attach-only-view'
import type { SavedAgentView } from '../../../../shared/pane-attach-only-view'
import {
  agentProviderSessionsEqual,
  isResumableTuiAgent,
  normalizeAgentProviderSession
} from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import { isPtyIncarnationId } from '../../../../shared/terminal/pty/lifecycle/pty-incarnation'
import { checkPtyIpcLaunchPane, resolveEarlyPaneKey } from './spawn-begin'
import { refuseClosedPaneSpawn } from './closed-pane-spawn-refusal'
import { createPtyIpcSpawnState } from './spawn-state'
import {
  makePaneSpawnReservationKey,
  paneSpawnReservationsByOwnerKey,
  pendingRuntimePaneCreatesByOwnerKey
} from '../pane/spawn-reservation'

// Never feed a saved view into the spawn pipeline: even an earlier positive
// liveness check cannot authorize a replacement if the terminal has since exited.
async function restoreSavedAgent(deps: PtySpawnIpcDeps, request: SavedAgentView) {
  const { tabId, leafId, worktreeId, sessionId, cols, rows, agent, providerSession } = request
  const pane = { tabId, leafId, worktreeId, cols, rows }
  const key = resolveEarlyPaneKey(pane)
  const reservation = makePaneSpawnReservationKey(worktreeId, null, key)
  const incarnationId =
    key && deps.store?.getWorkspaceSession().terminalPtyIncarnationsByPaneKey?.[key]
  if (
    process.platform !== 'linux' ||
    !key ||
    !reservation ||
    !isPtyIncarnationId(incarnationId) ||
    typeof sessionId !== 'string' ||
    !sessionId ||
    !normalizeAgentProviderSession(providerSession) ||
    !isResumableTuiAgent(agent) ||
    ![cols, rows].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 1000)
  ) {
    throw new Error('terminal_pane_owner_changed')
  }
  const isCurrent = () => {
    const session = deps.store?.getWorkspaceSession()
    const layout = session?.terminalLayoutsByTabId?.[tabId]
    const saved = session?.sleepingAgentSessionsByPaneKey?.[key]
    const tab = session?.tabsByWorktree?.[worktreeId]?.find((item) => item.id === tabId)
    return (
      tab?.worktreeId === worktreeId &&
      (!tab.ptyId || tab.ptyId === sessionId) &&
      layout?.root?.type === 'leaf' &&
      layout.root.leafId === leafId &&
      layout.ptyIdsByLeafId?.[leafId] === sessionId &&
      session?.terminalPtyIncarnationsByPaneKey?.[key] === incarnationId &&
      (saved?.origin === 'quit' || saved?.origin === 'live') &&
      !saved.connectionId &&
      saved.paneKey === key &&
      saved.worktreeId === worktreeId &&
      (!saved.tabId || saved.tabId === tabId) &&
      saved.agent === agent &&
      agentProviderSessionsEqual(agent, saved.providerSession, providerSession)
    )
  }
  if (!isCurrent()) {
    throw new Error('terminal_pane_owner_changed')
  }
  await deps.getLocalPtyStartupPromise()
  await deps.assertWorkspaceAcceptsNewPty(worktreeId, sessionId)
  await checkPtyIpcLaunchPane(createPtyIpcSpawnState(deps, { ...pane, sessionId }))
  refuseClosedPaneSpawn(deps.store, tabId, leafId)
  // Do not even join a different launch or the pending creation of its owner.
  if (
    paneSpawnReservationsByOwnerKey.has(reservation) ||
    pendingRuntimePaneCreatesByOwnerKey.has(reservation)
  ) {
    throw new Error('terminal_pane_owner_changed')
  }
  const adopted = await deps.adoptStablePane({
    ...pane,
    renderer: true,
    attachOnlyView: true,
    passiveRestore: { sessionId, incarnationId, isCurrent }
  })
  if (
    !isCurrent() ||
    !adopted?.result.isReattach ||
    adopted.result.id !== sessionId ||
    adopted.result.incarnationId !== incarnationId ||
    adopted.outcome?.kind === 'registration-exited'
  ) {
    throw new Error('terminal_pane_owner_changed')
  }
  return adopted.result
}

export function installPtySpawnIpcHandler(deps: PtySpawnIpcDeps): void {
  const ipcMain = getPtyIpc()
  ipcMain.removeHandler('pty:spawn')
  ipcMain.removeHandler('pty:restoreSavedAgent')
  const { getLocalPtyStartupPromise } = deps
  ipcMain.handle('pty:restoreSavedAgent', (_event, args: SavedAgentView) =>
    restoreSavedAgent(deps, args)
  )

  ipcMain.handle('pty:spawn', async (_event, args: PtySpawnIpcArgs) => {
    try {
      const startupPromise = getLocalPtyStartupPromise(
        getConnectionExecutionHostId(args.connectionId)
      )
      if (startupPromise) {
        await startupPromise
      }
      if (attachOnlyViewOf(args) && args.sessionId && args.initiallyHidden !== true) {
        return await attachViewAfterHiddenStart(
          args.sessionId,
          deps.transitionSpawnHiddenRendererPtyDeliveryState,
          () => runPtyIpcSpawn(deps, args)
        )
      }
      return await runPtyIpcSpawn(deps, args)
    } catch (error) {
      const message = formatTerminalStartFailure(error)
      if (message) {
        throw new Error(message)
      }
      throw error
    }
  })
}
