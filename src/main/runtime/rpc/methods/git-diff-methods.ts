import { defineMethod } from '../core'
import { remoteRpcContentBudget } from '../../../../shared/remote-rpc-content-budget'
import { GitBranchDiff, GitCommitDiff, GitDiff } from '../../../../shared/rpc-contract/git-params'

// Only WebSocket callers set clientKind; local/in-process diffs retain uncapped fidelity.
function remoteDiffContentBudget(
  clientKind: 'mobile' | 'runtime' | undefined,
  requestId: string | undefined
): number | undefined {
  return clientKind && requestId ? remoteRpcContentBudget(requestId) : undefined
}

export const GIT_DIFF_METHODS = [
  defineMethod({
    name: 'git.diff',
    permission: 'workspace',
    params: GitDiff,
    handler: async (params, { runtime, clientKind, requestId }) => {
      const args = [
        params.worktree,
        params.filePath,
        params.staged,
        params.compareAgainstHead,
        remoteDiffContentBudget(clientKind, requestId)
      ] as const
      if (params.freshWorkingTree) {
        return runtime.getRuntimeGitDiff(...args, params.oldPath, true)
      }
      return runtime.getRuntimeGitDiff(...args, ...(params.oldPath ? [params.oldPath] : []))
    }
  }),
  defineMethod({
    name: 'git.branchDiff',
    permission: 'workspace',
    params: GitBranchDiff,
    handler: async (params, { runtime, clientKind, requestId }) =>
      runtime.getRuntimeGitBranchDiff(
        params.worktree,
        params.compare,
        params.filePath,
        params.oldPath,
        remoteDiffContentBudget(clientKind, requestId)
      )
  }),
  defineMethod({
    name: 'git.commitDiff',
    permission: 'workspace',
    params: GitCommitDiff,
    handler: async (params, { runtime, clientKind, requestId }) =>
      runtime.getRuntimeGitCommitDiff(
        params.worktree,
        {
          commitOid: params.commitOid,
          parentOid: params.parentOid,
          filePath: params.filePath,
          oldPath: params.oldPath
        },
        remoteDiffContentBudget(clientKind, requestId)
      )
  })
]
