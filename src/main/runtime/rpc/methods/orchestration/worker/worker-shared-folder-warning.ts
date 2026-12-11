import { parseWorkerTerminalHostScope } from '../../../../../../shared/worker-terminal-host-scope'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { isEquivalentPaneKey } from '../../../../orchestration/db/pane-key-match'
import { ACTIVE_WORKERS_IN_FOLDER_SQL } from '../../../../orchestration/db/worker-dispatch/worker-folder-lookup'
import type { OrcaRuntimeService } from '../../../../orca-runtime'

type FolderWarningRuntime = Pick<
  OrcaRuntimeService,
  'getOrchestrationDispatchAuthority' | 'getPtyLivenessVerdict' | 'isPtyStopRequested'
>

const SEPARATE_PLACEMENT =
  'Their edits may overlap. Choose a separate folder or Git worktree, or run workers one at a time.'
const MAX_OBSERVED_ASSIGNMENTS = 32

function exactLocalAssignment(
  runtime: FolderWarningRuntime,
  db: OrchestrationDb,
  dispatchId: string,
  worktreeId: string
) {
  const dispatch = db.getDispatchContextById(dispatchId)
  const worker = db.getWorkerDispatch(dispatchId)
  const resource = db.getWorkerTerminalResourceByOwner(dispatchId)
  if (
    !dispatch ||
    (dispatch.status !== 'pending' && dispatch.status !== 'dispatched') ||
    db.getDispatchContext(dispatch.task_id)?.id !== dispatchId ||
    !worker ||
    (worker.state !== 'ready' && worker.state !== 'starting' && worker.state !== 'start_unknown') ||
    worker.worktree_id !== worktreeId ||
    !resource ||
    resource.worktree_id !== worktreeId ||
    (resource.ownership_state !== 'owned' && resource.ownership_state !== 'external') ||
    (resource.release_state !== 'not_requested' && resource.release_state !== 'retained') ||
    parseWorkerTerminalHostScope(dispatch.host_scope)?.kind !== 'local' ||
    parseWorkerTerminalHostScope(resource.host_scope)?.kind !== 'local'
  ) {
    return undefined
  }
  const run = db.getRun(dispatch.run_id)
  if (
    !run ||
    run.legacy ||
    run.home_database !== 'this_database' ||
    db.getFederatedDispatch(dispatchId)
  ) {
    return undefined
  }

  const terminal = runtime.getOrchestrationDispatchAuthority(resource.terminal_handle)
  if (
    !terminal?.ptyId ||
    terminal.worktreeId !== worktreeId ||
    terminal.hostScope.kind !== 'local' ||
    !terminal.paneKey ||
    !resource.pane_key ||
    !isEquivalentPaneKey(terminal.paneKey, resource.pane_key) ||
    !terminal.processIncarnation ||
    terminal.processIncarnation !== resource.process_incarnation ||
    !db.isDispatchProcessCurrent({
      dispatchId,
      paneKey: terminal.paneKey,
      processIncarnation: terminal.processIncarnation
    }) ||
    runtime.isPtyStopRequested(terminal.ptyId)
  ) {
    return undefined
  }
  const verdict = runtime.getPtyLivenessVerdict(terminal.ptyId)
  if (verdict?.status === 'exited') {
    return undefined
  }
  return {
    ptyId: terminal.ptyId,
    incarnation: terminal.processIncarnation,
    live: verdict?.status === 'live' && verdict.ptyIds.includes(terminal.ptyId)
  }
}

/** Advisory evidence at receipt time only. The current terminal owner supplies the exact local
 * assignment, not a path guess, a remembered PID, or attribution of an individual edit. */
export function sharedFolderWarning(
  runtime: FolderWarningRuntime,
  db: OrchestrationDb,
  dispatchId: string,
  worktreeId: string
): string | undefined {
  try {
    const current = exactLocalAssignment(runtime, db, dispatchId, worktreeId)
    if (!current) {
      return undefined
    }
    const peers = db.db
      .prepare(ACTIVE_WORKERS_IN_FOLDER_SQL)
      .all(worktreeId, dispatchId, MAX_OBSERVED_ASSIGNMENTS)
    let anotherAssignment = false
    for (const row of peers) {
      const peer = exactLocalAssignment(runtime, db, String(row.dispatch_id), worktreeId)
      if (!peer || peer.ptyId === current.ptyId || peer.incarnation === current.incarnation) {
        continue
      }
      if (peer.live) {
        return [
          'Another worker assigned to this folder has a live terminal.',
          SEPARATE_PLACEMENT
        ].join(' ')
      }
      anotherAssignment = true
    }
    return anotherAssignment
      ? [
          'Another worker is assigned to this folder; its terminal liveness is unverified.',
          SEPARATE_PLACEMENT
        ].join(' ')
      : undefined
  } catch {
    // Advisory only: do not turn an accepted dispatch into an unknown or failed launch.
    return undefined
  }
}
