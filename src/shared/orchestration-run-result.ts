/** A result names one immutable Git object, not a revision selector or a shell fragment. */
export function runResultOid(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
    ? value.toLowerCase()
    : undefined
}

export function isRunWorktreeStamp(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export type ReportedRunCommit = {
  oid: string
  worktreeId: string
  instanceId: string
  physicalStamp: string
}

export type RunResultReview =
  | { status: 'report-only'; runId: string; reason: string }
  | {
      status: 'verified'
      runId: string
      destination: { worktreeId: string; branch: string; oid: string }
      results: { taskId: string; dispatchId: string; worktreeId: string; oid: string }[]
      tip: string
      paths: string[]
    }
