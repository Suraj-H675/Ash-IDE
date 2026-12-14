// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import type { AppState } from '../store/types'
import type { TerminalActivationController } from './use-terminal-activation-actions'
import { createTabsCloseActions } from '../store/slices/tabs/tabs-close-actions'
import { createTerminalTabCloseActions } from '../store/terminals/terminal-tab-close'
import { createRecentlyClosedTabsSlice } from '../store/slices/recently-closed-tabs'
import { makeWorktree } from '../store/slices/worktrees-slice-test-fixtures'
import { useTerminalKeyboardShortcuts } from './use-terminal-keyboard-shortcuts'

const { getState, reopenClosedTab } = vi.hoisted(() => ({
  getState: vi.fn(),
  reopenClosedTab: vi.fn().mockReturnValue(true)
}))

vi.mock('../store', () => ({ useAppStore: { getState } }))
vi.mock('@/lib/workspace-tab-commands', () => ({ dispatchWorkspaceTabCommand: vi.fn() }))
vi.mock('@/lib/floating-workspace-terminal-actions', () => ({
  isFloatingWorkspacePanelFocused: () => false,
  isEventTargetInsideFloatingWorkspacePanel: () => false
}))
vi.mock('@/lib/terminal-shortcut-capture-notification', () => ({
  showTerminalShortcutCaptureNotification: vi.fn()
}))
vi.mock('@/lib/client-creation-action-error', () => ({ showClientCreationActionError: vi.fn() }))
vi.mock('@/lib/agent-detection-target-inventory', () => ({
  getDetectionTargetIdentityForWorktree: vi.fn()
}))
vi.mock('./agent-tab-shortcut-launch', () => ({}))
vi.mock('./terminal-agent-tab-shortcut', () => ({
  resolveTerminalAgentTabShortcut: () => ({ actionId: null })
}))
vi.mock('./terminal-workspace-editor-shortcuts', () => ({}))
// Provider teardown is outside the source fixture; both store close owners still run normally.
vi.mock('../store/slices/terminal-tab-retirement', () => ({
  buildTerminalTabRetirementPlan: () => ({
    localOrSshPtyIds: [],
    runtimeTerminals: [],
    cleanupOnlyPtyIds: [],
    unroutablePtyIds: []
  }),
  removeSleepingAgentSessionsForTab: vi.fn().mockReturnValue({})
}))
vi.mock('../store/terminals/terminal-tab-close-providers', () => ({
  startTerminalTabProviderRetirement: vi.fn()
}))
vi.mock('../store/terminals/legacy-relay-bridged-tab-close', () => ({
  stopLegacyRelayBridgedShellsForTab: vi.fn()
}))
vi.mock('../store/terminals/terminal-tab-close-layout-owner', () => ({
  recordTerminalTabCloseThroughLayoutOwner: () => true
}))
vi.mock('../store/terminals/terminal-surface-close-intent', () => ({
  commitTerminalSurfaceClose: vi.fn()
}))
vi.mock('../store/slices/retired-terminal-tab-state-sweep', () => ({
  sweepRetiredTerminalTabState: vi.fn()
}))
vi.mock('../store/slices/workspace-attention/subject-attention-transitions', () => ({
  removeTabsAttention: () => ({})
}))
vi.mock('../store/slices/workspace-attention/attention-removal-follow-up', () => ({
  settleAttentionRemovedBy: (_set: unknown, _get: unknown, run: () => void) => run()
}))

const workspaceId = 'repo::/tmp/synthetic-project'
const noAction = vi.fn()
const controllerFields = {
  handleCloseAllFiles: noAction,
  handleNewBrowserTab: noAction,
  handleNewBrowserTabSplitRight: noAction,
  handleNewFile: noAction,
  handleNewSimulatorTab: noAction,
  handleNewTab: noAction,
  keybindings: {},
  mobileEmulatorEnabled: false,
  terminalShortcutPolicy: 'orca-first'
} as const

function useShortcutsForSelection(activeWorktreeId: string | null): void {
  const input = { ...controllerFields, activeWorktreeId }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The production shortcut hook and handler only read the listed controller fields.
  const controller = input as unknown as TerminalActivationController
  useTerminalKeyboardShortcuts(controller)
}

function pressReopen(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'T',
    code: 'KeyT',
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true
  })
  document.body.dispatchEvent(event)
  return event
}

describe('desktop Reopen Closed Tab after the workspace empties', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Linux')
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('routes the existing Linux shortcut when a workspace remains selected', () => {
    getState.mockReturnValue({ activeWorktreeId: workspaceId, reopenClosedTab })
    renderHook(() => useShortcutsForSelection(workspaceId))
    const event = pressReopen()
    expect(event.defaultPrevented).toBe(true)
    expect(reopenClosedTab).toHaveBeenCalledExactlyOnceWith(workspaceId)
  })

  function mountTerminalClose({ reopenSource = true } = {}) {
    const local = makeWorktree({
      id: workspaceId,
      repoId: 'repo',
      path: '/tmp/synthetic-project',
      hostId: 'local'
    })
    const terminal = {
      id: 'terminal-source',
      worktreeId: workspaceId,
      startupCwd: '/tmp/synthetic-project'
    }
    const unified = {
      id: 'terminal-view',
      entityId: terminal.id,
      contentType: 'terminal',
      worktreeId: workspaceId
    }
    const createTab = vi.fn().mockReturnValue({ id: 'new-terminal' })
    const store = createStore<AppState>()((set, get, api) => {
      const initial = {
        ...createRecentlyClosedTabsSlice(set, get, api),
        ...createTabsCloseActions(set, get),
        ...createTerminalTabCloseActions(set, get),
        activeWorktreeId: workspaceId,
        activeWorkspaceExecutionHostId: 'local',
        activeView: 'terminal',
        activePendingCreationId: null,
        activeTabId: terminal.id,
        activeTabType: 'terminal',
        unifiedTabsByWorktree: { [workspaceId]: [unified] },
        tabsByWorktree: { [workspaceId]: [terminal] },
        browserTabsByWorktree: {},
        openFiles: [],
        activeTabIdByWorktree: { [workspaceId]: terminal.id },
        activeBrowserTabIdByWorktree: {},
        activeFileIdByWorktree: {},
        activeTabTypeByWorktree: {},
        tabBarOrderByWorktree: {},
        groupsByWorktree: {},
        activeGroupIdByWorktree: {},
        layoutByWorktree: {},
        repos: [{ id: 'repo', path: local.path, connectionId: null }],
        worktreesByRepo: { repo: [local] },
        detectedWorktreesByRepo: {},
        folderWorkspaces: [],
        projectGroups: [],
        expandedPaneByTabId: {},
        canExpandPaneByTabId: {},
        terminalLayoutsByTabId: {},
        localOnlyScrollbackByTabId: {},
        ptyIdsByTabId: {},
        lastKnownRelayPtyIdByTabId: {},
        deferredSshSessionIdsByTabId: {},
        pendingReconnectPtyIdByTabId: {},
        runtimePaneTitlesByTabId: {},
        unverifiedPtyLossTabIds: {},
        lastTerminalInputAtByPaneKey: {},
        sleepingAgentSessionsByPaneKey: {},
        pendingStartupByTabId: {},
        automaticAgentResumeClaimsByTabId: {},
        nativeChatLaunchPromptByTabId: {},
        nativeChatLaunchDraftByTabId: {},
        pendingInitialCwdByTabId: {},
        pendingIssueCommandSplitByTabId: {},
        cacheTimerByKey: {},
        closedTerminalTabTombstonesByTabId: {},
        pendingSnapshotByPtyId: {},
        pendingColdRestoreByPtyId: {},
        unreadTerminalTabs: {},
        createTab,
        setActiveWorktree: (id: string, hostId: 'local') =>
          set({ activeWorktreeId: id, activeWorkspaceExecutionHostId: hostId }),
        setActiveTabType: vi.fn()
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only renderer close/reopen slices and their required records are initialized in this isolated store.
      return initial as unknown as AppState
    })
    const reopen = vi.fn(store.getState().reopenClosedTab)
    store.setState({ reopenClosedTab: reopen })
    getState.mockImplementation(store.getState)
    const { rerender } = renderHook<void, string | null>(useShortcutsForSelection, {
      initialProps: workspaceId
    })
    const close = (): void => {
      act(() =>
        store.getState().closeTab(terminal.id, { reason: reopenSource ? 'user' : 'pty-exit' })
      )
      expect(store.getState().activeWorktreeId).toBeNull()
      rerender(null)
    }
    return { store, close, reopen, createTab, local }
  }

  it('reopens exactly the final explicitly user-closed terminal from Welcome', () => {
    const { store, close, reopen, createTab } = mountTerminalClose()
    close()
    expect(store.getState().recentlyClosedTerminalTabsByWorktree[workspaceId]).toHaveLength(1)
    expect(createTab).not.toHaveBeenCalled()

    expect(pressReopen().defaultPrevented).toBe(true)
    expect(reopen).not.toHaveBeenCalled()
    expect(createTab).toHaveBeenCalledExactlyOnceWith(workspaceId, undefined, undefined, {
      startupCwd: '/tmp/synthetic-project',
      activate: true
    })
    expect(store.getState().activeWorktreeId).toBe(workspaceId)
    expect(store.getState().welcomeTerminalClose).toBeNull()
    expect(pressReopen().defaultPrevented).toBe(false)
    expect(createTab).toHaveBeenCalledOnce()
  })

  it('does not treat process exit as an explicit Welcome reopen', () => {
    const { store, close, reopen, createTab } = mountTerminalClose({ reopenSource: false })
    store.setState({
      recentlyClosedTerminalTabsByWorktree: {
        [workspaceId]: [{ startupCwd: '/tmp/older-command' }]
      },
      recentlyClosedTabKindsByWorktree: { [workspaceId]: ['terminal'] }
    })
    close()
    expect(pressReopen().defaultPrevented).toBe(false)
    expect(reopen).not.toHaveBeenCalled()
    expect(createTab).not.toHaveBeenCalled()
  })

  it('never records a raw-id close for an already contested workspace', () => {
    const { store, close, reopen, local } = mountTerminalClose()
    store.setState({ worktreesByRepo: { repo: [local, { ...local, hostId: 'runtime:paired' }] } })
    close()
    expect(store.getState().welcomeTerminalClose).toBeNull()
    store.setState({ worktreesByRepo: { repo: [local] } })
    expect(pressReopen().defaultPrevented).toBe(false)
    expect(reopen).not.toHaveBeenCalled()
  })

  it('does not reopen after another user navigation during receipt consumption', () => {
    const { store, close, reopen } = mountTerminalClose()
    close()
    const unsubscribe = store.subscribe((next, before) => {
      if (before.welcomeTerminalClose && !next.welcomeTerminalClose) {
        store.setState({ activeWorktreeId: 'another-workspace' })
      }
    })
    try {
      expect(pressReopen().defaultPrevented).toBe(false)
      expect(reopen).not.toHaveBeenCalled()
      expect(store.getState().activeWorktreeId).toBe('another-workspace')
    } finally {
      unsubscribe()
    }
  })

  it('cannot substitute another terminal between the captured kind and snapshot claim', () => {
    const { store, close, createTab } = mountTerminalClose()
    close()
    const wanted = store.getState().recentlyClosedTerminalTabsByWorktree[workspaceId][0]
    const unsubscribe = store.subscribe((next, before) => {
      if (
        before.recentlyClosedTabKindsByWorktree[workspaceId]?.[0] === 'terminal' &&
        next.recentlyClosedTabKindsByWorktree[workspaceId]?.length === 0 &&
        next.recentlyClosedTerminalTabsByWorktree[workspaceId]?.[0] === wanted
      ) {
        store.setState({
          recentlyClosedTerminalTabsByWorktree: {
            [workspaceId]: [{ startupCwd: '/tmp/wrong-sibling' }]
          }
        })
      }
    })
    try {
      expect(pressReopen().defaultPrevented).toBe(true)
      expect(createTab).toHaveBeenCalledExactlyOnceWith(workspaceId, undefined, undefined, {
        startupCwd: '/tmp/synthetic-project',
        activate: true
      })
    } finally {
      unsubscribe()
    }
  })

  it('does not launch if navigation occurs synchronously when the exact entries are claimed', () => {
    const { store, close, createTab } = mountTerminalClose()
    close()
    const unsubscribe = store.subscribe((next, before) => {
      if (
        before.recentlyClosedTerminalTabsByWorktree[workspaceId]?.length === 1 &&
        next.recentlyClosedTerminalTabsByWorktree[workspaceId]?.length === 0
      ) {
        store.setState({ activeWorktreeId: 'another-workspace' })
      }
    })
    try {
      expect(pressReopen().defaultPrevented).toBe(false)
      expect(createTab).not.toHaveBeenCalled()
      expect(store.getState().activeWorktreeId).toBe('another-workspace')
      expect(store.getState().recentlyClosedTerminalTabsByWorktree[workspaceId]).toHaveLength(1)
      expect(store.getState().recentlyClosedTabKindsByWorktree[workspaceId]).toEqual(['terminal'])
    } finally {
      unsubscribe()
    }
  })

  it('keeps newer history and refuses if it replaces the claimed arrays before launch', () => {
    const { store, close, createTab } = mountTerminalClose()
    close()
    const newer = { startupCwd: '/tmp/newer-terminal' }
    const unsubscribe = store.subscribe((next, before) => {
      if (
        before.recentlyClosedTerminalTabsByWorktree[workspaceId]?.length === 1 &&
        next.recentlyClosedTerminalTabsByWorktree[workspaceId]?.length === 0
      ) {
        store.setState({
          recentlyClosedTerminalTabsByWorktree: { [workspaceId]: [newer] },
          recentlyClosedTabKindsByWorktree: { [workspaceId]: ['terminal'] }
        })
      }
    })
    try {
      expect(pressReopen().defaultPrevented).toBe(false)
      expect(createTab).not.toHaveBeenCalled()
      expect(store.getState().recentlyClosedTerminalTabsByWorktree[workspaceId]).toEqual([newer])
    } finally {
      unsubscribe()
    }
  })

  it.each(['removed', 'hidden', 'archived', 'twin', 'newer snapshot'] as const)(
    'does not reopen a no-longer-valid Welcome receipt (%s)',
    (change) => {
      const { store, close, reopen, createTab, local } = mountTerminalClose()
      close()
      expect(store.getState().welcomeTerminalClose).not.toBeNull()
      if (change === 'newer snapshot') {
        store.setState({
          recentlyClosedTerminalTabsByWorktree: { [workspaceId]: [{ startupCwd: '/other' }] }
        })
      } else if (change === 'twin') {
        store.setState({
          worktreesByRepo: { repo: [local, { ...local, hostId: 'runtime:paired' }] }
        })
      } else if (change === 'archived') {
        store.setState({ worktreesByRepo: { repo: [{ ...local, isArchived: true }] } })
      } else {
        store.setState({ worktreesByRepo: {} })
        if (change === 'hidden') {
          store.setState({
            detectedWorktreesByRepo: {
              repo: {
                repoId: 'repo',
                authoritative: true,
                source: 'git',
                worktrees: [
                  { ...local, visible: false, ownership: 'orca-managed', selectedCheckout: false }
                ]
              }
            }
          })
        }
      }
      expect(pressReopen().defaultPrevented).toBe(false)
      expect(reopen).not.toHaveBeenCalled()
      expect(createTab).not.toHaveBeenCalled()
      expect(store.getState().activeWorktreeId).toBeNull()
    }
  )
})
