// @vitest-environment happy-dom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ORCA_LAYOUT_OWNER_IS_MAIN } from '../../../../shared/layout-owner-switch'
import { useAppStore } from '../../store'
import { installIpcPtyWindow } from './pty-transport-test-harness'
import { createIpcPtyTransport } from './pty-transport'
import {
  createStore,
  LEAF_2,
  SOURCE_TAB_ID,
  TARGET_GROUP_ID,
  WORKTREE_ID
} from './terminal-pane-tab-detach-fixture'
import { useTerminalPaneTabDetachActions } from './use-terminal-pane-tab-detach-actions'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

afterEach(() => {
  cleanup()
  useAppStore.setState(useAppStore.getInitialState(), true)
  vi.unstubAllGlobals()
})

it.skipIf(ORCA_LAYOUT_OWNER_IS_MAIN)(
  'uses the settled local source receipt for an ordinary drop, not a pending or ID-only attach',
  async () => {
    vi.stubGlobal('window', window)
    const originalApi = window.api
    try {
      installIpcPtyWindow(window, {})
      const spawn = vi.mocked(window.api.pty.spawn)
      const main = vi.fn(async () => ({ status: 'refused', reason: 'pty_mismatch' }) as const)
      window.api.pty.moveLeafToNewTab = main
      const receipt = Promise.withResolvers<{ id: string; incarnationId: string }>()
      spawn.mockReturnValueOnce(receipt.promise)
      const transport = createIpcPtyTransport({
        worktreeId: WORKTREE_ID,
        tabId: SOURCE_TAB_ID,
        leafId: LEAF_2
      })
      const connecting = transport.connect({ url: '', callbacks: {} })
      const { groupsByWorktree, terminalLayoutsByTabId } = createStore()
      useAppStore.setState({ groupsByWorktree, terminalLayoutsByTabId })
      const manager = {
        getPanes: () => [{ id: 1 }, { id: 2 }],
        getLeafId: () => LEAF_2,
        detachPaneForExternalMove: vi.fn(() => true)
      }
      const controller = {
        managerRef: { current: manager },
        paneCwdRef: { current: new Map() },
        paneTransportsRef: { current: new Map([[2, transport]]) },
        persistLayoutSnapshot: vi.fn(),
        tabId: SOURCE_TAB_ID,
        worktreeId: WORKTREE_ID
      }
      const { result } = renderHook(() =>
        useTerminalPaneTabDetachActions(
          // oxlint-disable-next-line typescript/consistent-type-assertions -- The hook reads only its detach-specific refs.
          controller as unknown as Parameters<typeof useTerminalPaneTabDetachActions>[0]
        )
      )
      const drop = () => result.current.detachPaneToNewTab(2, { groupId: TARGET_GROUP_ID })
      await expect(drop()).resolves.toBeNull()
      expect(main).not.toHaveBeenCalled()
      receipt.resolve({ id: 'test-local-pty', incarnationId: 'exact-source' })
      await connecting
      await expect(drop()).resolves.toBeNull()
      expect(main).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ ptyId: 'test-local-pty' }),
        'exact-source'
      )
      transport.attach({ existingPtyId: 'test-local-pty', callbacks: {} })
      await expect(drop()).resolves.toBeNull()
      expect(main).toHaveBeenNthCalledWith(2, expect.objectContaining({ ptyId: 'test-local-pty' }))
      expect(manager.detachPaneForExternalMove).not.toHaveBeenCalled()
      transport.detach?.()
    } finally {
      window.api = originalApi
    }
  }
)
