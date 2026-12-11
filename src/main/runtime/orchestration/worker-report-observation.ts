import type { ReportedRunCommit } from '../../../shared/orchestration-run-result'
import type { OrchestrationDb } from './db'
import type { MessageRow, WorkerReportOutcome } from './types'

export type WorkerReportObservation = {
  id: string
  authorityId: string
  homeReceivedAt: number
}

export function workerReportObservation(msg: MessageRow): WorkerReportObservation {
  return {
    id: `worker_report:${msg.id}`,
    authorityId: `run_home:${msg.run_id}`,
    homeReceivedAt: Date.parse(msg.created_at)
  }
}

export function recordAcceptedReportFact(
  db: OrchestrationDb,
  params: {
    dispatchId: string
    outcome: WorkerReportOutcome
    observation?: WorkerReportObservation
    resultCommit?: ReportedRunCommit
  },
  duplicate = false
): void {
  if (!params.observation) {
    return
  }
  const existing = db
    .getAttemptObservationFacts(params.dispatchId)
    .find((fact) => fact.id === params.observation?.id)
  const sequence =
    existing?.sequence ??
    ((
      db.db
        .prepare(
          'SELECT MAX(sequence) AS sequence FROM attempt_observation_facts WHERE dispatch_id = ?'
        )
        .get(params.dispatchId) as { sequence: number | null }
    ).sequence ?? -1) + 1
  // A later report may not supply or replace the first accepted report's result.
  const resultCommit = duplicate
    ? existing?.facet === 'worker_report' && existing.payload.status === 'accepted'
      ? existing.payload.resultCommit
      : undefined
    : params.resultCommit
  db.recordAttemptObservation({
    id: params.observation.id,
    dispatchId: params.dispatchId,
    sequence,
    authorityId: params.observation.authorityId,
    authorityClock: 'home',
    facet: 'worker_report',
    payload: {
      status: 'accepted',
      outcome: params.outcome,
      reportId: params.observation.id,
      ...(resultCommit ? { resultCommit } : {})
    },
    sourceObservedAt: null,
    executionReceivedAt: null,
    homeReceivedAt: params.observation.homeReceivedAt
  })
}
