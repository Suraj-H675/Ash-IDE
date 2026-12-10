import { z } from 'zod'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { parseFederatedWorkerReportPayload } from '../../../../orchestration/federation-worker-report-payload'
import type { DispatchContextRow, TaskRow } from '../../../../orchestration/types'

const outcome = z.enum(['succeeded', 'failed'])
const storedResult = z.looseObject({
  provenance: z.literal('worker_report'),
  messageId: z.string().min(1),
  reportedBy: z.string(),
  completedBy: z.string(),
  outcome,
  subject: z.string(),
  body: z.string(),
  filesModified: z.array(z.string()),
  reportPath: z.string().nullable(),
  completedAt: z.iso.datetime()
})

function parseRecord(value: unknown): unknown {
  if (typeof value !== 'string') {
    return null
  }
  try {
    return JSON.parse(value)
  } catch {
    // Most manually entered task notes are not JSON.
    return null
  }
}

/** Older Run homes imported federated reports without recording an attempt observation.
 * Recover context, not authority: the original terminal Task snapshot names the mail,
 * and that mail must independently name this precise task, attempt and outcome. */
export function historicalFederatedReport(
  db: OrchestrationDb,
  dispatch: DispatchContextRow,
  task: TaskRow | undefined
): { outcome: 'succeeded' | 'failed'; subject: string; body: string } | undefined {
  if (
    !task ||
    task.id !== dispatch.task_id ||
    task.run_id !== dispatch.run_id ||
    (dispatch.status !== 'completed' && dispatch.status !== 'failed')
  ) {
    return
  }
  const remote = db.getFederatedDispatch(dispatch.id)
  if (!remote || remote.to_home_imported_sequence < 1) {
    return
  }

  const expected = dispatch.status === 'completed' ? 'succeeded' : 'failed'
  const author = `dispatch:${dispatch.id}`
  function match(snapshot: unknown) {
    const pointer = storedResult.safeParse(parseRecord(snapshot))
    if (!pointer.success) {
      return
    }
    const p = pointer.data
    if (p.reportedBy !== author || p.completedBy !== author || p.outcome !== expected) {
      return
    }

    const message = db.getMessageById(p.messageId)
    if (
      !message ||
      message.type !== 'worker_done' ||
      message.run_id !== dispatch.run_id ||
      message.subject !== p.subject ||
      message.body !== p.body
    ) {
      return
    }
    let mail
    try {
      mail = parseFederatedWorkerReportPayload(message.payload)
    } catch {
      return
    }
    if (
      mail.taskId !== dispatch.task_id ||
      mail.dispatchId !== dispatch.id ||
      mail.outcome !== expected ||
      mail.reportPath !== p.reportPath ||
      mail.filesModified.length !== p.filesModified.length ||
      !mail.filesModified.every((name, i) => name === p.filesModified[i])
    ) {
      return
    }
    return { outcome: mail.outcome, subject: message.subject, body: message.body }
  }

  if (task.status === dispatch.status) {
    const current = match(task.result)
    if (current) {
      return current
    }
  }
  // Reopening or retrying legitimately retired the previous terminal snapshot. Never
  // search arbitrary mailbox contents or write an observation for an old message.
  const history = db.db
    .prepare(
      'SELECT result FROM reopened_task_results WHERE task_id = ? AND status = ? ORDER BY id DESC'
    )
    .iterate(dispatch.task_id, dispatch.status)
  for (const row of history) {
    const prior = match(row.result)
    if (prior) {
      return prior
    }
  }
  return undefined
}
