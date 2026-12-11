import {
  isRunWorktreeStamp,
  runResultOid,
  type ReportedRunCommit
} from '../../../shared/orchestration-run-result'
import { parseWorkerTerminalHostScope } from '../../../shared/worker-terminal-host-scope'
import { CURRENT_CONTRACT_VERSION } from './db/contract-constants'
import type { OrchestrationDb } from './db'
import type { DispatchContextRow, WorkerDispatchRow } from './types'

function createdWorkerWorktreeIdentity(
  worker: WorkerDispatchRow
): Pick<ReportedRunCommit, 'instanceId' | 'physicalStamp'> | undefined {
  try {
    const effects: unknown = JSON.parse(worker.effects)
    if (!Array.isArray(effects)) {
      return undefined
    }
    const created = effects.filter(
      (effect) =>
        effect?.kind === 'worktree' &&
        (effect.action === 'created_child' || effect.action === 'created_top_level')
    )
    const [effect] = created
    if (
      created.length === 1 &&
      effect.id === worker.worktree_id &&
      typeof effect.instanceId === 'string' &&
      effect.instanceId &&
      isRunWorktreeStamp(effect.physicalStamp)
    ) {
      return { instanceId: effect.instanceId, physicalStamp: effect.physicalStamp }
    }
  } catch {
    // Incomplete or older worktree evidence remains inspect-only.
  }
  return undefined
}

export function localWorkerResultCommit(
  db: OrchestrationDb,
  dispatch: DispatchContextRow,
  claimedOid: unknown
): ReportedRunCommit | undefined {
  const oid = runResultOid(claimedOid)
  if (
    !oid ||
    dispatch.contract_version !== CURRENT_CONTRACT_VERSION ||
    !dispatch.process_incarnation ||
    parseWorkerTerminalHostScope(dispatch.host_scope)?.kind !== 'local' ||
    db.getFederatedDispatch(dispatch.id)
  ) {
    return undefined
  }
  const run = db.getRun(dispatch.run_id)
  const worker = db.getWorkerDispatch(dispatch.id)
  if (!run || run.legacy || run.home_database !== 'this_database' || !worker?.worktree_id) {
    return undefined
  }
  const identity = createdWorkerWorktreeIdentity(worker)
  return identity ? { oid, ...identity, worktreeId: worker.worktree_id } : undefined
}
