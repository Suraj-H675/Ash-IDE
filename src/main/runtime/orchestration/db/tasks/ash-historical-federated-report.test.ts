import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { earlierWork } from '../../../rpc/methods/orchestration/worker/worker-earlier-work'
import { OrchestrationDb } from '../../db'
import { parseFederatedLifecycle } from '../../federation-sync-message'

describe('historical Run-home reports without an attempt observation', () => {
  let db: OrchestrationDb
  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
  })
  afterEach(() => db.close())

  function previouslyImported(outcome: 'succeeded' | 'failed' = 'succeeded') {
    const run = db.createRun({
      objective: 'Parcel audit',
      coordinatorHandle: null,
      coordinatorPaneKey: null
    })
    const task = db.createTask({ runId: run.id, spec: 'Count cartons' })
    const { dispatch } = db.createStartingWorkerDispatch({
      taskId: task.id,
      creator: { kind: 'system' },
      maxDepth: 4,
      startOptions: {},
      federation: {
        environmentId: 'depot',
        environmentName: 'Depot',
        peerFingerprint: 'test-peer',
        protocolVersion: 1
      }
    })
    db.markWorkerDispatchReady(dispatch.id)
    const wire = {
      from: 'term_depot',
      subject: 'Inventory',
      body: 'Nine sealed cartons',
      type: 'worker_done' as const,
      priority: 'normal' as const,
      threadId: null,
      payload: JSON.stringify({ taskId: task.id, dispatchId: dispatch.id, outcome })
    }
    const msgId = 'msg_test_cartons'
    const report = parseFederatedLifecycle(wire, msgId, dispatch.id, task.id)
    if (report.kind !== 'worker_report') {
      throw new Error('expected a valid report')
    }
    // The three durable effects of the previous federated importer. Do not delete any newer
    // evidence to fake an upgrade, or use the new importer (which writes an observation).
    db.insertMessage({ ...wire, threadId: undefined, id: msgId, runId: run.id, to: 'term_home' })
    expect(
      db.settleWorkerReport({
        dispatchId: dispatch.id,
        taskId: task.id,
        outcome,
        result: report.result
      }).action
    ).toBe('settled')
    db.setFederatedHomeImportSequence(dispatch.id, 1)
    const original = db.getDispatchContextById(dispatch.id)
    if (!original) {
      throw new Error('missing persisted attempt')
    }
    return { run, task, original, wire, msgId, report }
  }

  it.each(['succeeded', 'failed'] as const)(
    'keeps the old %s report with its attempt before and after reopen',
    (outcome) => {
      const { task, original } = previouslyImported(outcome)
      const history = () => earlierWork(db, original)
      const claimed = `Historical worker message (reported ${outcome}): Inventory — Nine sealed cartons`
      expect(history()).toContain(claimed)
      expect(db.updateTaskStatus(task.id, 'ready')).toMatchObject({
        result: null,
        completed_at: null
      })
      expect(history()).toContain(claimed)
      const replacement = db.createStartingWorkerDispatch({
        taskId: task.id,
        creator: { kind: 'system' },
        maxDepth: 4,
        startOptions: {}
      })
      expect(earlierWork(db, replacement.dispatch)).not.toContain('Nine sealed cartons')
      expect(
        db.getAttemptObservationFacts(original.id).filter((f) => f.facet === 'worker_report')
      ).toEqual([])
    }
  )

  it('requires matching source mail and attribution, not a plausible current Task result or unrelated mail', () => {
    const { original, task, run, wire, msgId, report } = previouslyImported()
    const other = db.createRun({
      objective: 'Other depot',
      coordinatorHandle: null,
      coordinatorPaneKey: null
    })
    const pointer: Record<string, unknown> = JSON.parse(report.result)
    const variants = [
      { id: 'msg_foreign_run', runId: other.id, payload: wire.payload },
      {
        id: 'msg_foreign_attempt',
        runId: run.id,
        payload: JSON.stringify({ taskId: task.id, dispatchId: 'ctx_other', outcome: 'succeeded' })
      },
      {
        id: 'msg_foreign_task',
        runId: run.id,
        payload: JSON.stringify({
          taskId: 'task_other',
          dispatchId: original.id,
          outcome: 'succeeded'
        })
      },
      {
        id: 'msg_wrong_outcome',
        runId: run.id,
        payload: JSON.stringify({ taskId: task.id, dispatchId: original.id, outcome: 'failed' })
      }
    ]
    for (const v of variants) {
      db.insertMessage({ ...wire, threadId: undefined, to: 'term_home', ...v })
    }
    for (const altered of [
      ...variants.map((v) => ({ messageId: v.id })),
      { messageId: 'msg_absent' },
      { completedBy: 'term_depot' },
      { reportedBy: 'dispatch:ctx_other' },
      { outcome: 'failed' },
      { subject: 'Different subject' },
      { body: 'Unverified replacement' },
      { provenance: 'operator_note' },
      { completedAt: 'not generated' },
      { reportPath: '/unexpected' },
      { filesModified: ['unexpected'] },
      { completedAt: undefined }
    ]) {
      db.updateTaskStatus(task.id, 'completed', JSON.stringify({ ...pointer, ...altered }))
      expect(earlierWork(db, original)).not.toContain('Historical worker message')
    }
    db.updateTaskStatus(task.id, 'completed', 'Unstructured manual result')
    expect(db.getMessageById(msgId)?.body).toBe('Nine sealed cartons')
    expect(earlierWork(db, original)).not.toContain('Nine sealed cartons')
    expect(db.updateTaskStatus(task.id, 'ready')?.result).toBeNull()
    expect(earlierWork(db, original)).not.toContain('Historical worker message')
  })

  it('never lets old mail override a newer explicit report disposition', () => {
    const { run, original } = previouslyImported()
    db.recordAttemptObservation({
      id: 'test_rejected_report',
      dispatchId: original.id,
      sequence: 1,
      authorityId: `run_home:${run.id}`,
      authorityClock: 'home',
      facet: 'worker_report',
      payload: { status: 'rejected', reason: 'Original report not verified' },
      homeReceivedAt: 1
    })
    expect(earlierWork(db, original)).not.toContain('Nine sealed cartons')
  })
})
