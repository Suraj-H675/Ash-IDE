import type Database from '../../../../sqlite/sync-database'

/** Use the same predicate for visible ready work, retry promotion, and the actual Dispatch claim. */
export function completedPrerequisitesSql(task: 'tasks' | 't'): string {
  return `NOT EXISTS (
    SELECT 1 FROM json_each(${task}.deps) requested
    LEFT JOIN tasks dependency ON dependency.id = requested.value AND dependency.run_id = ${task}.run_id
    WHERE dependency.status IS NOT 'completed'
  )`
}

export function hasCompletedPrerequisites(db: Database.Database, taskId: string): boolean {
  return Boolean(
    db
      .prepare(`SELECT 1 FROM tasks WHERE id = ? AND ${completedPrerequisitesSql('tasks')}`)
      .get(taskId)
  )
}
