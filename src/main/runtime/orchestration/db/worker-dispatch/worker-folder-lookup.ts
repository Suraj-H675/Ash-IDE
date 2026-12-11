// Keep the query and partial index on exactly the same active-state predicate.
const ACTIVE_FOLDER_ASSIGNMENT = "state IN ('starting', 'ready', 'start_unknown')"
const ACTIVE_FOLDER_INDEX = 'idx_worker_dispatches_active_folder'

export const INSTALL_ACTIVE_WORKER_FOLDER_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS ${ACTIVE_FOLDER_INDEX}
    ON worker_dispatches(worktree_id, dispatch_id)
    WHERE ${ACTIVE_FOLDER_ASSIGNMENT};
`

// A warning on Main's receipt path must never fall back to walking settled history.
export const ACTIVE_WORKERS_IN_FOLDER_SQL = `
  SELECT dispatch_id FROM worker_dispatches INDEXED BY ${ACTIVE_FOLDER_INDEX}
  WHERE worktree_id = ? AND dispatch_id != ? AND ${ACTIVE_FOLDER_ASSIGNMENT}
  LIMIT ?
`
