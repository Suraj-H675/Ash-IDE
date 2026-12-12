// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalSleepingPaneOverlay } from './TerminalSleepingPaneOverlay'
import { TerminalPaneSleepingPortals } from './TerminalPaneSleepingPortals'
import type { TerminalPaneController } from './use-terminal-pane-controller'
import { showHistoryOnlyQuitPane } from '@/lib/pane-spawn-deferral-registry'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import {
  createRightSidebarState,
  type RightSidebarState
} from '@/store/slices/editor/actions/right-sidebar-state'
import { createStore } from 'zustand/vanilla'
import type { EditorGet, EditorSet } from '@/store/slices/editor/types/editor-set-get'

const mocks = vi.hoisted(() => ({ getState: vi.fn() }))
vi.mock('@/store', () => ({ useAppStore: { getState: mocks.getState } }))

vi.mock('@/i18n/i18n', () => ({
  translate: (_key: string, fallback: string) => fallback
}))

afterEach(cleanup)

describe('TerminalSleepingPaneOverlay', () => {
  it('says the session is asleep, why, and that it is saved', () => {
    render(<TerminalSleepingPaneOverlay reason="paused" onResume={vi.fn()} />)

    expect(screen.getByText('Sleeping — click to resume')).toBeInTheDocument()
    expect(screen.getByText(/paused because the host stopped unexpectedly/)).toBeInTheDocument()
    expect(screen.getByText(/Your session is saved/)).toBeInTheDocument()
  })

  it('resumes once from the button and from anywhere on the pane', async () => {
    const onResume = vi.fn()
    const user = userEvent.setup()
    render(<TerminalSleepingPaneOverlay reason="live_cap" onResume={onResume} />)

    await user.click(screen.getByRole('button', { name: 'Resume' }))
    expect(onResume).toHaveBeenCalledOnce()
    await user.click(screen.getByText('Sleeping — click to resume'))
    expect(onResume).toHaveBeenCalledTimes(2)
  })

  it('offers to resume automatic restores only when the host can clear its pause', async () => {
    const onResume = vi.fn()
    const onResumeAutomaticRestores = vi.fn()
    const user = userEvent.setup()
    const { rerender } = render(<TerminalSleepingPaneOverlay reason="paused" onResume={onResume} />)
    expect(screen.queryByRole('button', { name: 'Resume automatic restores' })).toBeNull()

    rerender(
      <TerminalSleepingPaneOverlay
        reason="paused"
        onResume={onResume}
        onResumeAutomaticRestores={onResumeAutomaticRestores}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Resume automatic restores' }))
    expect(onResumeAutomaticRestores).toHaveBeenCalledOnce()
    expect(onResume).not.toHaveBeenCalled()
  })
})

it('opens the existing Agents history through a keyboard-accessible action, without a start action', async () => {
  const sidebar = createStore<RightSidebarState>()((set, get) =>
    createRightSidebarState(set as EditorSet, get as EditorGet)
  )
  mocks.getState.mockImplementation(sidebar.getState)
  const user = userEvent.setup()
  const leafId = '22222222-2222-4222-8222-222222222222'
  const key = makePaneKey('tab', leafId)
  const container = document.body.appendChild(document.createElement('div'))
  const terminal = { options: { disableStdin: false } }
  const controller = {
    tabId: 'tab',
    managedPanes: [{ id: 2, leafId, container, terminal }]
  } as unknown as TerminalPaneController
  const first = showHistoryOnlyQuitPane(key, terminal)
  const remount = showHistoryOnlyQuitPane(key, terminal)
  try {
    render(<TerminalPaneSleepingPortals controller={controller} />)
    act(first)
    expect(terminal.options.disableStdin).toBe(true)
    expect(screen.getByRole('status')).toHaveTextContent('This saved agent wasn’t started.')
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
    expect(sidebar.getState().rightSidebarOpen).toBe(false)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Open Agents' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(sidebar.getState()).toMatchObject({
      rightSidebarOpen: true,
      rightSidebarTab: 'vault',
      rightSidebarRouteRequestId: 1,
      aiVaultSearchFocusRequested: true
    })
    act(remount)
    expect(terminal.options.disableStdin).toBe(false)
    expect(screen.queryByRole('status')).toBeNull()
  } finally {
    act(remount)
    container.remove()
  }
})
