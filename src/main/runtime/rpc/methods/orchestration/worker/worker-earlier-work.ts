import { z } from 'zod'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { isTuiAgent } from '../../../../../../shared/agent-launch/catalog/tui-agent-config'
import type { DispatchContextRow, TaskRow } from '../../../../orchestration/types'
import { historicalFederatedReport } from './ash-historical-federated-report'

const EARLIER_WORK_CLIP = 2_000

const StartOptions = z.looseObject({
  agent: z.string().nullish(),
  launch: z
    .looseObject({
      requested: z
        .looseObject({ model: z.string().nullish(), effort: z.string().nullish() })
        .nullish()
    })
    .nullish()
})

const ReportPayload = z.looseObject({
  dispatchId: z.string().optional(),
  taskId: z.string().optional(),
  outcome: z.enum(['succeeded', 'failed']).optional()
})

function parseJson(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** The agent and launch choices the worker first started with, for a fresh start of the same kind. */
export function parseStartOptions(raw: string): {
  agent?: string
  model?: string
  effort?: string
} {
  const parsed = StartOptions.safeParse(parseJson(raw))
  if (!parsed.success) {
    return {}
  }
  const requested = parsed.data.launch?.requested
  return {
    agent: isTuiAgent(parsed.data.agent) ? parsed.data.agent : undefined,
    model: requested?.model ?? undefined,
    effort: requested?.effort ?? undefined
  }
}

function attemptReport(
  db: OrchestrationDb,
  dispatch: DispatchContextRow,
  task: TaskRow | undefined
) {
  const prefix = 'worker_report:'
  const facts = db.getAttemptObservationFacts(dispatch.id)
  for (let i = facts.length - 1; i >= 0; i--) {
    const fact = facts[i]
    // The Run home binds the report to an attempt at settlement, including legacy messages
    // whose payload omitted the outcome. A current Task-level result is not evidence of ownership.
    if (
      fact.facet !== 'worker_report' ||
      fact.payload.status !== 'accepted' ||
      fact.taskId !== dispatch.task_id ||
      fact.authorityClock !== 'home' ||
      fact.authorityId !== `run_home:${dispatch.run_id}` ||
      fact.payload.reportId !== fact.id ||
      !fact.id.startsWith(prefix)
    ) {
      continue
    }
    const msg = db.getMessageById(fact.id.slice(prefix.length))
    if (!msg || msg.type !== 'worker_done' || msg.run_id !== dispatch.run_id) {
      continue
    }
    const payload = ReportPayload.safeParse(msg.payload === null ? {} : parseJson(msg.payload))
    if (
      !payload.success ||
      (payload.data.dispatchId !== undefined && payload.data.dispatchId !== dispatch.id) ||
      (payload.data.taskId !== undefined && payload.data.taskId !== dispatch.task_id) ||
      (payload.data.outcome !== undefined && payload.data.outcome !== fact.payload.outcome)
    ) {
      continue
    }
    return { label: `Its report (${fact.payload.outcome})`, subject: msg.subject, body: msg.body }
  }
  // Explicit modern report evidence wins, including a rejection. Historical mail is
  // useful to the original worker, but is not an accepted observation in a new DB.
  if (!facts.some((fact) => fact.facet === 'worker_report')) {
    const historical = historicalFederatedReport(db, dispatch, task)
    if (historical) {
      return { label: `Historical worker message (reported ${historical.outcome})`, ...historical }
    }
  }
  return null
}

/** The earlier task and report, for a fresh agent that cannot reopen the conversation. */
export function earlierWork(db: OrchestrationDb, latest: DispatchContextRow): string {
  const task = db.getTask(latest.task_id)
  const clip = (text: string) =>
    text.length > EARLIER_WORK_CLIP ? `${text.slice(0, EARLIER_WORK_CLIP)}…` : text
  const lines = ['Earlier work on this worker (its conversation could not be reopened):']
  if (task) {
    lines.push(`Earlier task: ${clip(task.spec)}`)
  }
  const report = attemptReport(db, latest, task)
  if (report) {
    const text = [report.subject, report.body].filter(Boolean).join(' — ')
    lines.push(`${report.label}: ${clip(text)}`)
  }
  return lines.join('\n')
}
