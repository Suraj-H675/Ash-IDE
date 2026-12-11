import {
  isRunWorktreeStamp,
  runResultOid,
  type ReportedRunCommit
} from '../../../shared/orchestration-run-result'
import type { OrchestrationDb } from './db'
import { CURRENT_CONTRACT_VERSION } from './db/contract-constants'
import {
  exposeAttemptObservationFact,
  type AttemptObservationStorageRow
} from './db/attempt-observation-store'
import { localWorkerResultCommit } from './worker-result-commit'

const MAX_TASKS = 12

export type RunWorkerResult = ReportedRunCommit & {
  taskId: string
  dispatchId: string
  reportId: string
}

function reportMessageId(result: unknown): string | undefined {
  try {
    if (typeof result !== 'string') {
      return undefined
    }
    const value = JSON.parse(result)
    if (
      value?.provenance === 'worker_report' &&
      value.outcome === 'succeeded' &&
      typeof value.messageId === 'string'
    ) {
      return value.messageId
    }
  } catch {
    // Manual notes and legacy results are not commit evidence.
  }
  return undefined
}

/** Read only the current Task/winning attempt, never historical retry results or ambient mail. */
export function readRunResultEvidence(
  db: OrchestrationDb,
  runId: string
): { sources: RunWorkerResult[] } | { reason: string } {
  const run = db.getRun(runId)
  if (!run) {
    return { reason: 'Run not found.' }
  }
  if (run.legacy || run.home_database !== 'this_database') {
    return { reason: 'Only current local manual Runs can be reviewed here.' }
  }
  const tasks = db.db
    .prepare('SELECT id, status, result FROM tasks WHERE run_id = ? ORDER BY id LIMIT ?')
    .all(runId, MAX_TASKS + 1)
  if (tasks.length > MAX_TASKS) {
    return { reason: 'This Run has too many tasks for a complete review.' }
  }
  if (tasks.length === 0 || tasks.some((task) => task.status !== 'completed')) {
    return { reason: 'Every task in this Run must complete successfully before review.' }
  }
  if (
    db.db
      .prepare(
        "SELECT 1 FROM dispatch_contexts WHERE run_id = ? AND status IN ('pending', 'dispatched') LIMIT 1"
      )
      .get(runId)
  ) {
    return { reason: 'This Run still has an active worker attempt.' }
  }

  const sources: RunWorkerResult[] = []
  for (const task of tasks) {
    const taskId = String(task.id)
    const reportId = reportMessageId(task.result)
    const mail = reportId && db.getMessageById(reportId)
    const factId = `worker_report:${reportId}`
    const row = db.db
      .prepare('SELECT * FROM attempt_observation_facts WHERE id = ?')
      .get(factId) as AttemptObservationStorageRow | undefined
    let fact
    try {
      fact = row ? exposeAttemptObservationFact(row) : undefined
    } catch {
      return { reason: 'A task has damaged result evidence and cannot be verified.' }
    }
    const dispatch = fact && db.getDispatchContextById(fact.dispatchId)
    const claimed =
      fact?.facet === 'worker_report' &&
      fact.authorityClock === 'home' &&
      fact.authorityId === `run_home:${runId}` &&
      fact.taskId === taskId &&
      fact.payload.status === 'accepted' &&
      fact.payload.outcome === 'succeeded' &&
      fact.payload.reportId === factId
        ? fact.payload.resultCommit
        : undefined
    if (
      !reportId ||
      !mail ||
      mail.type !== 'worker_done' ||
      mail.run_id !== runId ||
      !dispatch ||
      dispatch.status !== 'completed' ||
      dispatch.run_id !== runId ||
      dispatch.task_id !== taskId ||
      db.getDispatchContext(taskId)?.id !== dispatch.id ||
      dispatch.contract_version !== CURRENT_CONTRACT_VERSION ||
      db.getWorkerDispatch(dispatch.id)?.state !== 'succeeded' ||
      !claimed ||
      !runResultOid(claimed.oid) ||
      !isRunWorktreeStamp(claimed.physicalStamp)
    ) {
      return { reason: 'A task has no accepted result commit from a new local worker worktree.' }
    }
    const current = localWorkerResultCommit(db, dispatch, claimed.oid)
    if (
      !current ||
      current.instanceId !== claimed.instanceId ||
      current.physicalStamp !== claimed.physicalStamp ||
      current.worktreeId !== claimed.worktreeId
    ) {
      return { reason: 'A worker checkout no longer matches its original Run result.' }
    }
    sources.push({ ...current, taskId, dispatchId: dispatch.id, reportId })
  }
  const workerWorktrees = new Set(sources.map((source) => source.worktreeId))
  if (workerWorktrees.size !== sources.length) {
    return { reason: 'Run results share a checkout; individual results cannot be verified.' }
  }
  return { sources }
}
