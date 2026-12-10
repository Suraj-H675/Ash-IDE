import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { earlierWork } from '../../../rpc/methods/orchestration/worker/worker-earlier-work'
import { OrchestrationDb } from '../../db'
import { workerReportObservation } from '../../worker-report-observation'
import { createRootDispatch } from '../root-dispatch-test-fixture'

describe('manual Run retries recheck prerequisites and use the correct attempt report', () => {
  let db: OrchestrationDb
  let runId: string
  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
    runId = db.createRun({
      objective: 'Build verified parcels',
      coordinatorHandle: null,
      coordinatorPaneKey: null
    }).id
  })
  afterEach(() => db.close())

  function newPair() {
    const a = db.createTask({ runId, spec: 'Review the parcel' })
    const b = db.createTask({ runId, spec: 'Pack the parcel', deps: [a.id] })
    db.updateTaskStatus(a.id, 'completed', 'First attempt: inspector checked this parcel.')
    return { a, b }
  }
  function start(taskId: string, retryOf?: string) {
    return db.createStartingWorkerDispatch({
      taskId,
      retryOf,
      creator: { kind: 'system' },
      maxDepth: 4,
      startOptions: {}
    })
  }

  it('leaves an active lease intact but waits to offer or claim the next attempt', () => {
    const { a, b } = newPair()
    const lease = createRootDispatch(db, b.id, 'term_pack')
    db.updateTaskStatus(a.id, 'ready')
    expect(db.getActiveDispatchForTerminal('term_pack')?.id).toBe(lease.id)
    db.failDispatch(lease.id, 'Packing paused')
    expect(db.getTask(b.id)?.status).toBe('pending')
    expect(db.listTasks({ runId, ready: true }).map((t) => t.id)).not.toContain(b.id)
    expect(() => createRootDispatch(db, b.id, 'term_next')).toThrow(/only ready/)
    expect(() => start(b.id)).toThrow(/only a ready/)
    db.updateTaskStatus(a.id, 'completed')
    expect(db.getTask(b.id)?.status).toBe('ready')
    expect(start(b.id).dispatch.task_id).toBe(b.id)
  })

  it('guards both new claim paths against a persisted ready row from an older version', () => {
    const { a, b } = newPair()
    db.updateTaskStatus(a.id, 'ready')
    db.db.prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(b.id)
    expect(db.listTasks({ runId, ready: true }).map((t) => t.id)).not.toContain(b.id)
    expect(db.listTasksWithDispatch({ runId, ready: true }).map((t) => t.id)).not.toContain(b.id)
    expect(() => createRootDispatch(db, b.id, 'term_existing')).toThrow(/dependencies/)
    expect(() => start(b.id)).toThrow(/dependencies/)
    expect(db.getDispatchContext(b.id)).toBeUndefined()
    db.updateTaskStatus(a.id, 'completed')
    expect(createRootDispatch(db, b.id, 'term_existing').task_id).toBe(b.id)
  })

  it('gates explicit failed-worker retries until the reopened prerequisite is completed', () => {
    const { a, b } = newPair()
    const first = createRootDispatch(db, b.id, 'term_original')
    db.updateTaskStatus(b.id, 'failed', 'The box was damaged')
    db.updateTaskStatus(a.id, 'ready')
    const previous = () =>
      db.db.prepare('SELECT result FROM reopened_task_results WHERE task_id = ?').all(b.id)
    expect(() => start(b.id, first.id)).toThrow(/dependencies/)
    expect(previous()).toEqual([])
    expect(db.getDispatchContext(b.id)?.id).toBe(first.id)
    db.updateTaskStatus(a.id, 'completed')
    expect(start(b.id, first.id).dispatch.retry_of_dispatch_id).toBe(first.id)
    expect(previous()).toEqual([{ result: 'The box was damaged' }])
  })

  it('does not requeue a disconnected worker with an unfinished prerequisite', () => {
    const { a, b } = newPair()
    const first = start(b.id)
    db.markWorkerDispatchReady(first.dispatch.id)
    db.updateTaskStatus(a.id, 'ready')
    db.reconcileMissingWorkerTerminal(first.dispatch.id, 'Disconnected')
    expect(db.getTask(b.id)?.status).toBe('pending')
    expect(db.getWorkerDispatch(first.dispatch.id)?.state).toBe('abandoned')
    db.updateTaskStatus(a.id, 'completed')
    expect(db.getTask(b.id)?.status).toBe('ready')
  })

  it('does not claim a previous successful note as a new result; an explicit new note still wins', () => {
    const { a } = newPair()
    expect(db.updateTaskStatus(a.id, 'ready')).toMatchObject({ result: null, completed_at: null })
    expect(db.updateTaskStatus(a.id, 'completed')).toMatchObject({
      result: null,
      completed_at: expect.any(String)
    })
    expect(db.updateTaskStatus(a.id, 'ready', 'Current inspection note')).toMatchObject({
      result: 'Current inspection note',
      completed_at: null
    })
    const prior = () =>
      db.db
        .prepare('SELECT status, result FROM reopened_task_results WHERE task_id = ? ORDER BY id')
        .all(a.id)
    expect(prior()).toEqual([
      { status: 'completed', result: 'First attempt: inspector checked this parcel.' }
    ])
    db.updateTaskStatus(a.id, 'failed', 'Second inspection interrupted')
    db.updateTaskStatus(a.id, 'ready', 'A third inspection')
    expect(prior().map((row) => row.result)).toEqual([
      'First attempt: inspector checked this parcel.',
      'Second inspection interrupted'
    ])
    db.db.prepare('DELETE FROM tasks WHERE id = ?').run(a.id)
    expect(prior()).toEqual([])
  })

  it('retains an imported report on its own attempt across a retry, without a live peer', () => {
    const task = db.createTask({ runId, spec: 'Verify the parcel label' })
    const { dispatch } = db.createStartingWorkerDispatch({
      taskId: task.id,
      creator: { kind: 'system' },
      maxDepth: 4,
      startOptions: {},
      federation: {
        environmentId: 'fixture',
        environmentName: 'Parcel room',
        peerFingerprint: 'fixture-peer',
        protocolVersion: 1
      }
    })
    db.markWorkerDispatchReady(dispatch.id)
    const report = {
      dispatchId: dispatch.id,
      sequence: 1,
      message: {
        id: 'msg_parcel_report',
        runId,
        from: 'term_parcel',
        to: 'term_coord',
        subject: 'Label checked',
        body: 'One carton matched',
        type: 'worker_done' as const,
        priority: 'normal' as const,
        payload: JSON.stringify({ taskId: task.id, dispatchId: dispatch.id, outcome: 'succeeded' })
      },
      lifecycle: {
        kind: 'worker_report' as const,
        taskId: task.id,
        outcome: 'succeeded' as const,
        result: 'Stored label outcome'
      }
    }
    expect(db.importFederatedRelayItem(report).lifecycle?.action).toBe('settled')
    expect(db.importFederatedRelayItem(report).duplicate).toBe(true)
    db.updateTaskStatus(task.id, 'ready')
    expect(earlierWork(db, dispatch)).toContain('One carton matched')
    const replacement = start(task.id)
    expect(earlierWork(db, replacement.dispatch)).not.toContain('One carton matched')
  })

  it('retains each accepted worker message without attributing it to an unrelated attempt', () => {
    const t = db.createTask({ runId, spec: 'Check the parcel' })
    const send = (label: string) => {
      const worker = createRootDispatch(db, t.id, `term_${label}`)
      const payload = {
        taskId: t.id,
        dispatchId: worker.id,
        ...(label === 'first' ? {} : { outcome: 'succeeded' })
      }
      const msg = db.insertMessage({
        runId,
        from: worker.assignee_handle!,
        to: 'term_coordinator',
        type: 'worker_done',
        subject: label,
        body: `${label} report details`,
        payload: JSON.stringify(payload)
      })
      expect(
        db.settleWorkerReport({
          taskId: t.id,
          dispatchId: worker.id,
          outcome: 'succeeded',
          result: JSON.stringify({
            provenance: 'worker_report',
            messageId: msg.id,
            outcome: 'succeeded',
            subject: msg.subject,
            body: msg.body
          }),
          observation: workerReportObservation(msg)
        }).action
      ).toBe('settled')
      return worker
    }
    const first = send('first')
    db.updateTaskStatus(t.id, 'ready')
    expect(db.getTask(t.id)?.result).toBeNull()
    expect(earlierWork(db, first)).toContain('first report details')
    const second = send('second')
    expect(earlierWork(db, second)).toContain('second report details')
    expect(earlierWork(db, first)).not.toContain('second report details')
    expect(earlierWork(db, first)).toContain('first report details')
    db.updateTaskStatus(t.id, 'ready')
    expect(earlierWork(db, second)).toContain('second report details')
  })
})
