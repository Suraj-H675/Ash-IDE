import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'
import { createRootDispatch } from '../root-dispatch-test-fixture'

describe('manually reopening a Run task', () => {
  let db: OrchestrationDb
  let runId: string

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
    runId = db.createRun({
      objective: 'Review and package a change',
      coordinatorHandle: null,
      coordinatorPaneKey: null
    }).id
  })

  afterEach(() => db.close())

  it('holds waiting successors until the reopened prerequisite completes again', () => {
    const review = db.createTask({ runId, spec: 'Review patch' })
    const format = db.createTask({ runId, spec: 'Check format' })
    const packageTask = db.createTask({
      runId,
      spec: 'Package reviewed patch',
      deps: [review.id, format.id]
    })
    const docs = db.createTask({ runId, spec: 'Write release notes' })

    db.updateTaskStatus(review.id, 'completed')
    db.updateTaskStatus(format.id, 'completed')
    expect(db.listTasks({ runId, ready: true }).map((task) => task.id)).toContain(packageTask.id)
    db.updateTaskStatus(review.id, 'ready')
    expect(db.getTask(packageTask.id)?.status).toBe('pending')
    expect(db.listTasks({ runId, ready: true }).map((task) => task.id)).not.toContain(
      packageTask.id
    )
    expect(() => createRootDispatch(db, packageTask.id, 'term_packager')).toThrow(
      /not.*ready|only ready/i
    )
    expect(db.getTask(docs.id)?.status).toBe('ready')

    db.updateTaskStatus(format.id, 'ready')
    db.updateTaskStatus(review.id, 'completed')
    expect(db.getTask(packageTask.id)?.status).toBe('pending')
    db.updateTaskStatus(format.id, 'completed')
    expect(db.getTask(packageTask.id)?.status).toBe('ready')
    expect(createRootDispatch(db, packageTask.id, 'term_packager').task_id).toBe(packageTask.id)
    db.updateTaskStatus(review.id, 'failed')
    expect(db.getTask(packageTask.id)?.status).toBe('dispatched')
    expect(db.getActiveDispatchForTerminal('term_packager')?.task_id).toBe(packageTask.id)
  })

  it('returns an active task without a stale finish timestamp and preserves its previous dispatch', () => {
    const work = db.createTask({ runId, spec: 'Verify a candidate' })
    const first = createRootDispatch(db, work.id, 'term_verifier')
    const failed = db.updateTaskStatus(work.id, 'failed', 'Candidate failed its first check')
    expect(failed?.completed_at).toEqual(expect.any(String))
    const previous = db.getDispatchContextById(first.id)
    expect(previous?.last_failure).toBe('Candidate failed its first check')
    const reopened = db.updateTaskStatus(work.id, 'ready', 'Check the corrected candidate')
    expect(reopened).toMatchObject({
      status: 'ready',
      completed_at: null,
      result: 'Check the corrected candidate'
    })
    expect(db.getDispatchContextById(first.id)).toEqual(previous)
  })
})
