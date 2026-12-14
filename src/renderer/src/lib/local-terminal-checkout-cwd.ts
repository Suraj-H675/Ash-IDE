import type { AppState } from '@/store/types'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host'
import type { TerminalCheckoutCwd } from '../../../shared/workspace-layout/terminal-tab-types'
import { findIndexedWorktreeOwnerForHost } from './worktree-runtime-owner-index'

/** A retained folder choice cannot follow a retired, archived or rebound checkout row. */
export function isCurrentLocalTerminalCheckout(
  state: Pick<AppState, 'worktreesByRepo'>,
  worktreeId: string,
  checkout: TerminalCheckoutCwd
): boolean {
  if (checkout.worktreeId !== worktreeId) {
    return false
  }
  const row = findIndexedWorktreeOwnerForHost(
    state.worktreesByRepo,
    worktreeId,
    LOCAL_EXECUTION_HOST_ID
  )
  return (
    !!row && !row.isArchived && row.repoId === checkout.repoId && row.path === checkout.worktreePath
  )
}
