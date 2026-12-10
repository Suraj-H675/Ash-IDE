import { OrchestrationError } from '../../orchestration-error'
import { taskNotStartableError } from '../../task-dispatch-refusal'
import { hasCompletedPrerequisites } from './task-prerequisites'
import type { TaskRow, TaskStatus } from '../../types'
import { settleActiveDispatchesForTask } from '../dispatch-context/dispatch-completion'
import type { OrchestrationDb } from '../orchestration-db'
import {
  beginLifecycleWriteTransaction,
  commitLifecycleWriteTransaction,
  rollbackLifecycleWriteTransaction,
  transitionLifecycleWithDb
} from '../lifecycle-transition'

const UPDATE_TASK_STATUS_SAVEPOINT = 'update_task_status'

export function updateTaskStatus(
  this: OrchestrationDb,
  id: string,
  status: TaskStatus,
  result?: string
): TaskRow | undefined {
  const terminalStatus = status === 'completed' || status === 'failed'
  const requiresActiveDispatch = status === 'dispatched'
  const permitsActiveDispatch = terminalStatus || requiresActiveDispatch
  // Reserve the WAL writer before lifecycle reads to avoid a stale snapshot.
  const transaction = beginLifecycleWriteTransaction(this.db, UPDATE_TASK_STATUS_SAVEPOINT)
  try {
    const task = this.getTask(id)
    if (!task) {
      commitLifecycleWriteTransaction(this.db, transaction)
      return undefined
    }
    const active = this.db
      .prepare(
        `SELECT id FROM dispatch_contexts
         WHERE task_id = ? AND status IN ('pending', 'dispatched')
         ORDER BY rowid DESC LIMIT 1`
      )
      .get(id) as { id: string } | undefined
    // A live supervised worker forbids Task reopening; a dispatched no-op remains legal (#16904).
    const reopensUnderWorker = requiresActiveDispatch && task.status !== 'dispatched'
    const activeWorker =
      terminalStatus || reopensUnderWorker
        ? (this.db
            .prepare(
              `SELECT active.id
             FROM dispatch_contexts active
             JOIN worker_dispatches worker ON worker.dispatch_id = active.id
             WHERE active.task_id = ? AND active.status IN ('pending', 'dispatched')
               AND worker.state NOT IN ('failed', 'succeeded', 'stopped', 'abandoned')
             ORDER BY active.rowid DESC LIMIT 1`
            )
            .get(id) as { id: string } | undefined)
        : undefined
    if (activeWorker) {
      throw new OrchestrationError(
        'task_not_startable',
        `Task ${id} cannot move to ${status} while supervised Dispatch ${activeWorker.id} is active; stop or settle its worker first.`,
        { taskId: id, dispatchId: activeWorker.id }
      )
    }
    if (requiresActiveDispatch && !active) {
      throw new OrchestrationError(
        'task_not_startable',
        `Task ${id} cannot move to dispatched without an active Dispatch.`,
        { taskId: id }
      )
    }
    if (active && !permitsActiveDispatch) {
      throw new OrchestrationError(
        'task_not_startable',
        `Task ${id} cannot move to ${status} while Dispatch ${active.id} is active.`,
        { taskId: id, dispatchId: active.id }
      )
    }
    if (status === 'ready' && !hasCompletedPrerequisites(this.db, id)) {
      throw taskNotStartableError(
        this,
        `Task ${id} cannot be ready before its dependencies finish.`,
        task
      )
    }
    if (task.status === status && result === undefined) {
      commitLifecycleWriteTransaction(this.db, transaction)
      return task
    }
    const reopening = (task.status === 'completed' || task.status === 'failed') && !terminalStatus
    try {
      transitionLifecycleWithDb(this.db, {
        entity: 'task',
        id,
        from: task.status,
        to: status,
        projection: {
          result: result ?? (reopening ? null : task.result),
          completed_at: terminalStatus ? new Date().toISOString() : null
        }
      })
    } catch (error) {
      if (!(error instanceof OrchestrationError) || error.code !== 'lifecycle_conflict') {
        throw error
      }
      const current = this.getTask(id)
      // A concurrent identical update is idempotent; invalid lifecycle edges still fail.
      if (!current || current.status !== status) {
        throw error
      }
      commitLifecycleWriteTransaction(this.db, transaction)
      return current
    }
    if (terminalStatus) {
      settleActiveDispatchesForTask(this, id, status, result)
    }
    if (status === 'completed') {
      this.promoteReadyTasks(id)
    } else if (task.status === 'completed') {
      // Reopening withdraws readiness, not work that a successor has already started or finished.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the query projects the tasks schema's TEXT primary key.
      const successors = this.db
        .prepare(
          `SELECT id FROM tasks
           WHERE run_id = ? AND status = 'ready'
             AND EXISTS (SELECT 1 FROM json_each(tasks.deps) WHERE value = ?)`
        )
        .all(task.run_id, id) as Pick<TaskRow, 'id'>[]
      for (const successor of successors) {
        transitionLifecycleWithDb(this.db, {
          entity: 'task',
          id: successor.id,
          from: 'ready',
          to: 'pending'
        })
      }
    }
    const updatedTask = this.getTask(id)
    commitLifecycleWriteTransaction(this.db, transaction)
    return updatedTask
  } catch (error) {
    rollbackLifecycleWriteTransaction(this.db, transaction)
    throw error
  }
}

export type TaskStatusTransitionMethods = {
  updateTaskStatus: typeof updateTaskStatus
}

export function attachTaskStatusTransition(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, { updateTaskStatus })
}
