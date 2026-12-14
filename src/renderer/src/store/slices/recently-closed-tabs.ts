import type { StateCreator } from 'zustand'
import type { TerminalCheckoutCwd } from '../../../../shared/workspace-layout/terminal-tab-types'
import type { AppState } from '../types'
import { resolveOwner, runtimeEnvironmentIdForWorkspaceOwner } from '@/lib/resolve-owner'
import { selectWorkspaceByHostTarget } from '../workspace-record-selectors'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host'
import { isFloatingWorkspaceId } from '../../../../shared/floating-workspace-worktree'
import { hostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import {
  isWindowsAbsolutePathLike,
  relativePathInsideRoot
} from '../../../../shared/cross-platform-path'
import {
  restoreRecentlyClosedTabPosition,
  type RecentlyClosedTabPosition
} from './recently-closed-tab-position'

export {
  createRecentlyClosedTabPositionIndex,
  getRecentlyClosedTabPosition,
  insertTabAtRecentlyClosedPosition,
  restoreRecentlyClosedTabPosition
} from './recently-closed-tab-position'
export type {
  RecentlyClosedTabPosition,
  RecentlyClosedTabPositionIndex
} from './recently-closed-tab-position'

/** Reopen user-closed terminals as fresh shells at original cwd, never old PTYs, scrollback or agent sessions (Ghostty semantics). */
export type ClosedTerminalTabSnapshot = {
  startupCwd?: string
  localCheckoutReopenCwd?: TerminalCheckoutCwd
  shellOverride?: string
  customTitle?: string
  color?: string
  position?: RecentlyClosedTabPosition
}

export type RecentlyClosedTabKind = 'terminal' | 'browser' | 'editor'

type WelcomeTerminalClose = {
  worktreeId: string
  path: string
  repoId: string
  snapshot: ClosedTerminalTabSnapshot
}

function visibleLocalWorkspace(state: AppState, worktreeId: string) {
  if (isFloatingWorkspaceId(worktreeId)) {
    return undefined
  }
  // The close history is keyed by bare id; an active host hint must not mask a twin.
  const owner = resolveOwner(
    state.activeWorktreeId === worktreeId
      ? { ...state, activeWorkspaceExecutionHostId: null }
      : state,
    { workspaceId: worktreeId }
  )
  if (
    owner.kind !== 'resolved' ||
    owner.owner.endpoint.kind !== 'self' ||
    owner.owner.at !== LOCAL_EXECUTION_HOST_ID
  ) {
    return undefined
  }
  const row = selectWorkspaceByHostTarget(
    state,
    hostWorktreeTarget({ id: worktreeId, hostId: LOCAL_EXECUTION_HOST_ID })
  )
  return row?.isArchived ? undefined : row
}

function isWorkspaceWelcome(state: AppState): boolean {
  return (
    state.activeWorktreeId === null &&
    state.activeView === 'terminal' &&
    state.activePendingCreationId === null
  )
}

function matchesWelcomeWorkspace(state: AppState, receipt: WelcomeTerminalClose): boolean {
  const row = visibleLocalWorkspace(state, receipt.worktreeId)
  return row?.path === receipt.path && row.repoId === receipt.repoId
}

function openClosedTerminalSnapshot(
  get: () => AppState,
  worktreeId: string,
  snapshot: ClosedTerminalTabSnapshot
): void {
  const state = get()
  const checkout = snapshot.localCheckoutReopenCwd
  const workspace = checkout ? visibleLocalWorkspace(state, worktreeId) : undefined
  const keepCheckoutCwd =
    checkout?.worktreeId === worktreeId &&
    workspace?.path === checkout.worktreePath &&
    workspace.repoId === checkout.repoId &&
    (!state.activeWorkspaceExecutionHostId ||
      state.activeWorkspaceExecutionHostId === LOCAL_EXECUTION_HOST_ID)
  const tab = state.createTab(worktreeId, snapshot.position?.groupId, snapshot.shellOverride, {
    ...(snapshot.startupCwd ? { startupCwd: snapshot.startupCwd } : {}),
    ...(keepCheckoutCwd ? { localCheckoutReopenCwd: checkout } : {}),
    activate: true
  })
  if (snapshot.customTitle) {
    get().setTabCustomTitle(tab.id, snapshot.customTitle)
  }
  if (snapshot.color) {
    get().setTabColor(tab.id, snapshot.color)
  }
  get().setActiveTabType('terminal', worktreeId)
  restoreRecentlyClosedTabPosition(get, worktreeId, tab.id, snapshot.position)
}

export function captureWelcomeTerminalClose(
  state: AppState,
  worktreeId: string,
  snapshot: ClosedTerminalTabSnapshot | undefined
): WelcomeTerminalClose | null {
  if (
    !snapshot ||
    state.activeWorktreeId !== worktreeId ||
    (state.activeWorkspaceExecutionHostId &&
      state.activeWorkspaceExecutionHostId !== LOCAL_EXECUTION_HOST_ID) ||
    state.recentlyClosedTerminalTabsByWorktree[worktreeId]?.[0] !== snapshot
  ) {
    return null
  }
  const row = visibleLocalWorkspace(state, worktreeId)
  return row ? { worktreeId, path: row.path, repoId: row.repoId, snapshot } : null
}

const MAX_RECENT_CLOSED_TERMINAL_TABS = 10
// Cross-type history exceeds per-type cap 10; drained snapshot kinds are skipped on pop.
const MAX_RECENT_CLOSED_TAB_KINDS = 30

// Partial single-slice test stores can omit these maps.
export function pushClosedTerminalTabSnapshot(
  map: Record<string, ClosedTerminalTabSnapshot[]> | undefined,
  worktreeId: string,
  snapshot: ClosedTerminalTabSnapshot
): Record<string, ClosedTerminalTabSnapshot[]> {
  return {
    ...map,
    [worktreeId]: [snapshot, ...(map?.[worktreeId] ?? [])].slice(0, MAX_RECENT_CLOSED_TERMINAL_TABS)
  }
}

export function pushRecentlyClosedTabKind(
  map: Record<string, RecentlyClosedTabKind[]> | undefined,
  worktreeId: string,
  kind: RecentlyClosedTabKind,
  count = 1
): Record<string, RecentlyClosedTabKind[]> {
  // No-op pushes preserve identity for unrelated subscribers, like closeTab unread maps.
  if (count <= 0) {
    return map ?? {}
  }
  // Thousands of close-all entries beyond history cap cannot affect reopen order.
  const retainedCount = Math.min(count, MAX_RECENT_CLOSED_TAB_KINDS)
  return {
    ...map,
    [worktreeId]: [
      ...(Array(retainedCount).fill(kind) as RecentlyClosedTabKind[]),
      ...(map?.[worktreeId] ?? [])
    ].slice(0, MAX_RECENT_CLOSED_TAB_KINDS)
  }
}

export function remapClosedTerminalTabSnapshotCwds(
  snapshots: ClosedTerminalTabSnapshot[],
  oldWorktreePath: string,
  newWorktreePath: string
): ClosedTerminalTabSnapshot[] {
  return snapshots.map((snapshot) => {
    if (!snapshot.startupCwd) {
      return snapshot
    }
    const relative = relativePathInsideRoot(oldWorktreePath, snapshot.startupCwd)
    if (relative === null) {
      return snapshot
    }
    if (!relative) {
      return { ...snapshot, startupCwd: newWorktreePath }
    }
    const useBackslash =
      isWindowsAbsolutePathLike(newWorktreePath) && newWorktreePath.includes('\\')
    const separator = useBackslash ? '\\' : '/'
    const base = newWorktreePath.replace(/[\\/]+$/g, '')
    const suffix = useBackslash ? relative.replace(/\//g, '\\') : relative
    return { ...snapshot, startupCwd: `${base}${separator}${suffix}` }
  })
}

export type RecentlyClosedTabsSlice = {
  /** Newest-first snapshots of user-closed terminal tabs, per worktree. */
  recentlyClosedTerminalTabsByWorktree: Record<string, ClosedTerminalTabSnapshot[]>
  /** Newest-first close order across the terminal/browser/editor reopen stacks
   *  so Cmd+Shift+T pops true cross-type MRU (Chrome/Ghostty semantics). */
  recentlyClosedTabKindsByWorktree: Record<string, RecentlyClosedTabKind[]>
  /** One explicit local terminal close that landed the workbench on Welcome. Not persisted. */
  welcomeTerminalClose: WelcomeTerminalClose | null
  reopenWelcomeTerminalTab: () => boolean
  reopenClosedTerminalTab: (worktreeId: string) => boolean
  reopenClosedTab: (worktreeId: string) => boolean
}

export const createRecentlyClosedTabsSlice: StateCreator<
  AppState,
  [],
  [],
  RecentlyClosedTabsSlice
> = (set, get) => ({
  recentlyClosedTerminalTabsByWorktree: {},
  recentlyClosedTabKindsByWorktree: {},
  welcomeTerminalClose: null,

  reopenWelcomeTerminalTab: () => {
    const state = get()
    const receipt = state.welcomeTerminalClose
    if (!receipt || !isWorkspaceWelcome(state)) {
      return false
    }
    const { worktreeId, snapshot } = receipt
    const snapshots = state.recentlyClosedTerminalTabsByWorktree[worktreeId]
    const kinds = state.recentlyClosedTabKindsByWorktree[worktreeId]
    if (
      snapshots?.[0] !== snapshot ||
      kinds?.[0] !== 'terminal' ||
      !matchesWelcomeWorkspace(state, receipt)
    ) {
      set({ welcomeTerminalClose: null })
      return false
    }

    // Claim the exact receipt and both history entries in one publish. The ordinary multi-kind
    // reopen has fallback semantics and can observe different entries across its publishes.
    const remainingSnapshots = snapshots.slice(1)
    const remainingKinds = kinds.slice(1)
    set({
      welcomeTerminalClose: null,
      recentlyClosedTerminalTabsByWorktree: {
        ...state.recentlyClosedTerminalTabsByWorktree,
        [worktreeId]: remainingSnapshots
      },
      recentlyClosedTabKindsByWorktree: {
        ...state.recentlyClosedTabKindsByWorktree,
        [worktreeId]: remainingKinds
      }
    })
    const live = get()
    if (
      !isWorkspaceWelcome(live) ||
      live.welcomeTerminalClose !== null ||
      live.recentlyClosedTerminalTabsByWorktree[worktreeId] !== remainingSnapshots ||
      live.recentlyClosedTabKindsByWorktree[worktreeId] !== remainingKinds ||
      !matchesWelcomeWorkspace(live, receipt)
    ) {
      // A synchronous subscriber can navigate during the claim. Restore the history only if
      // these are still our arrays on the same workspace; never overwrite another close.
      set((current) =>
        current.recentlyClosedTerminalTabsByWorktree[worktreeId] === remainingSnapshots &&
        current.recentlyClosedTabKindsByWorktree[worktreeId] === remainingKinds &&
        matchesWelcomeWorkspace(current, receipt)
          ? {
              recentlyClosedTerminalTabsByWorktree: {
                ...current.recentlyClosedTerminalTabsByWorktree,
                [worktreeId]: snapshots
              },
              recentlyClosedTabKindsByWorktree: {
                ...current.recentlyClosedTabKindsByWorktree,
                [worktreeId]: kinds
              }
            }
          : current
      )
      return false
    }

    openClosedTerminalSnapshot(get, worktreeId, snapshot)
    // Select the already reopened tab. Opening an empty workspace first would seed another tab.
    const after = get()
    if (
      isWorkspaceWelcome(after) &&
      after.welcomeTerminalClose === null &&
      matchesWelcomeWorkspace(after, receipt)
    ) {
      after.setActiveWorktree(worktreeId, LOCAL_EXECUTION_HOST_ID)
    }
    return true
  },

  reopenClosedTerminalTab: (worktreeId) => {
    // Skip local reopen for runtime-owned terminals: phantom shells race host snapshots; dispatcher falls through to browser/editor. Direct import avoids store cycle. Local/SSH are supported; remote terminal reopen remains deferred.
    const owner = runtimeEnvironmentIdForWorkspaceOwner(get(), { workspaceId: worktreeId })
    // Why: a twin's reopen would spawn a local shell for a tab that may have lived on the other host.
    if (owner.kind === 'ambiguous' || owner.environmentId?.trim()) {
      return false
    }
    // Atomically pop inside set or rapid reopen gestures restore the same snapshot twice.
    let snapshot: ClosedTerminalTabSnapshot | undefined
    set((s) => {
      const stack = s.recentlyClosedTerminalTabsByWorktree[worktreeId] ?? []
      snapshot = stack[0]
      if (!snapshot) {
        return s
      }
      return {
        recentlyClosedTerminalTabsByWorktree: {
          ...s.recentlyClosedTerminalTabsByWorktree,
          [worktreeId]: stack.slice(1)
        }
      }
    })
    if (!snapshot) {
      return false
    }

    openClosedTerminalSnapshot(get, worktreeId, snapshot)
    return true
  },

  reopenClosedTab: (worktreeId) => {
    // Kind entries can outlive tighter/deduped snapshots; skip drained kinds, bounded by one shift per entry.
    for (;;) {
      let kind: RecentlyClosedTabKind | undefined
      set((s) => {
        const kinds = s.recentlyClosedTabKindsByWorktree[worktreeId] ?? []
        kind = kinds[0]
        if (!kind) {
          return s
        }
        return {
          recentlyClosedTabKindsByWorktree: {
            ...s.recentlyClosedTabKindsByWorktree,
            [worktreeId]: kinds.slice(1)
          }
        }
      })
      if (!kind) {
        return false
      }
      const reopened =
        kind === 'terminal'
          ? get().reopenClosedTerminalTab(worktreeId)
          : kind === 'browser'
            ? get().reopenClosedBrowserTab(worktreeId) !== null
            : get().reopenClosedEditorTab(worktreeId)
      if (reopened) {
        return true
      }
    }
  }
})
