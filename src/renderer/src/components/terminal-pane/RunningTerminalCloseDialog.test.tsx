// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { guardRunningTerminalClose } from '../terminal/running-terminal-close-guard'
import { closeTerminalTab } from '../terminal/terminal-tab-actions'
import { makeTerminalTab } from '@/store/slices/worktrees-slice-test-fixtures'
import * as TerminalInspection from '@/runtime/runtime-terminal-inspection'
import {
  useRunningTerminalCloseConfirmStore,
  type RunningTerminalCloseConfirmRequest
} from '@/store/running-terminal-close-confirm'
import RunningTerminalCloseDialog from './RunningTerminalCloseDialog'

vi.mock('@/runtime/runtime-terminal-inspection', async (importOriginal) => ({
  ...(await importOriginal<typeof TerminalInspection>()),
  inspectRuntimeTerminalProcess: vi.fn()
}))

const initialState = useAppStore.getInitialState()
const mountedRoots: Root[] = []

// Advance a clock past the store’s 350ms queued-request guard instead of racing real time.
let clock = 1_000

function advancePastGuard(): void {
  clock += 400
}

async function renderDialog(
  request: Partial<RunningTerminalCloseConfirmRequest> & { onConfirm: () => void },
  updateSettings: AppState['updateSettings']
): Promise<void> {
  useAppStore.setState({ updateSettings })
  useRunningTerminalCloseConfirmStore.getState().requestRunningTerminalCloseConfirm({
    terminalTabId: 'tab-1',
    tabLabel: 'dev server',
    copyKind: 'command',
    ...request
  })

  await mountDialog()
}

async function mountDialog(): Promise<void> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  mountedRoots.push(root)

  await act(async () => {
    root.render(<RunningTerminalCloseDialog />)
  })
}

function getButton(label: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent === label
  )
  if (!button) {
    throw new Error(`Button not found: ${label}`)
  }
  return button
}

function getCheckbox(): HTMLButtonElement {
  const checkbox = document.body.querySelector<HTMLButtonElement>('[role="checkbox"]')
  if (!checkbox) {
    throw new Error('Checkbox not found')
  }
  return checkbox
}

describe('RunningTerminalCloseDialog', () => {
  beforeEach(() => {
    useAppStore.setState(initialState, true)
    // Keep time monotonic because the singleton store retains guard deadlines between tests.
    clock += 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
  })

  afterEach(async () => {
    while (useRunningTerminalCloseConfirmStore.getState().runningTerminalCloseConfirm !== null) {
      advancePastGuard()
      useRunningTerminalCloseConfirmStore.getState().dismissRunningTerminalClose()
    }
    vi.mocked(Date.now).mockRestore()
    await act(async () => {
      for (const root of mountedRoots.splice(0)) {
        root.unmount()
      }
    })
    document.body.innerHTML = ''
    useAppStore.setState(initialState, true)
  })

  it('names the tab so a background close is not ambiguous', async () => {
    const onConfirm = vi.fn()
    const updateSettings = vi.fn().mockResolvedValue(undefined)

    await renderDialog({ onConfirm }, updateSettings)

    expect(document.body.textContent).toContain('Stop running command?')
    expect(document.body.textContent).toContain('dev server')

    await act(async () => {
      getButton('Stop and Close').click()
    })

    expect(updateSettings).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('uses the agent copy for an agent pane', async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)

    await renderDialog({ onConfirm: vi.fn(), copyKind: 'agent' }, updateSettings)

    expect(document.body.textContent).toContain('Stop this agent?')
    expect(document.body.textContent).toContain(
      'This terminal will not resume automatically. Cancel and put the workspace to sleep to resume it later.'
    )
    expect(getButton('Stop Agent')).toBeTruthy()
  })

  it('uses truthful chat copy and the shared opt-out without terminal sleep advice', async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)
    const onConfirm = vi.fn()
    await renderDialog({ onConfirm, copyKind: 'chat-agent' }, updateSettings)
    expect(document.body.textContent).toContain('Stop this agent?')
    expect(document.body.textContent).toContain(
      "Closing this chat will stop the agent's current work."
    )
    expect(document.body.textContent).not.toContain('terminal')
    await act(async () => {
      getCheckbox().click()
    })
    await act(async () => {
      getButton('Stop Agent').click()
    })
    expect(updateSettings).toHaveBeenCalledWith({
      skipCloseTerminalWithRunningProcessConfirm: true
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  // Async process probes can overlap the synchronous pinned queue; only one modal/focus trap may open.
  it('waits for a visible pinned confirmation instead of stacking a second modal', async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)
    useAppStore.setState({
      pinnedTabCloseConfirm: { tabLabel: 'pinned tab', onConfirm: vi.fn() }
    })

    await renderDialog({ onConfirm: vi.fn() }, updateSettings)

    expect(document.body.textContent).not.toContain('Stop running command?')

    await act(async () => {
      useAppStore.setState({ pinnedTabCloseConfirm: null })
    })

    expect(document.body.textContent).toContain('Stop running command?')
  })

  it.each([
    { subject: 'another tab', tabId: 'tab-2', subjectKey: 'next-tab' },
    { subject: 'changed panes in the same tab', tabId: 'tab-1', subjectKey: 'new-pane-scope' }
  ])('does not carry the opt-out tick over to $subject', async ({ tabId, subjectKey }) => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)
    const nextOnConfirm = vi.fn()

    await renderDialog(
      {
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
        scope: { key: 'initial-scope', isCurrent: () => true, onStale: vi.fn() }
      },
      updateSettings
    )
    await act(async () => {
      useRunningTerminalCloseConfirmStore.getState().requestRunningTerminalCloseConfirm({
        terminalTabId: tabId,
        scope: { key: subjectKey, isCurrent: () => true, onStale: vi.fn() },
        tabLabel: 'build watcher',
        copyKind: 'command',
        onConfirm: nextOnConfirm
      })
    })

    await act(async () => {
      getCheckbox().click()
    })
    await act(async () => {
      getButton('Cancel').click()
    })

    expect(document.body.textContent).toContain('build watcher')
    expect(getCheckbox().getAttribute('data-state')).toBe('unchecked')

    advancePastGuard()
    await act(async () => {
      getButton('Stop and Close').click()
    })

    expect(updateSettings).not.toHaveBeenCalled()
    expect(nextOnConfirm).toHaveBeenCalledTimes(1)
  })

  it('cannot apply opt-out or accept an unseen close from a stale PTY scope', async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)
    const firstClose = vi.fn()
    const firstCancel = vi.fn()
    const nextClose = vi.fn()
    useAppStore.setState({ updateSettings, ptyIdsByTabId: { 'tab-1': ['pty-current'] } })
    vi.mocked(TerminalInspection.inspectRuntimeTerminalProcess).mockResolvedValue({
      foregroundProcess: 'sleep',
      hasChildProcesses: true
    })
    await mountDialog()

    await act(async () => {
      guardRunningTerminalClose({
        terminalTabId: 'tab-1',
        tabLabel: 'original panes',
        onClose: firstClose,
        onCancel: firstCancel
      })
    })
    expect(document.body.textContent).toContain('original panes')
    await act(async () => {
      getCheckbox().click()
    })
    expect(getCheckbox().getAttribute('data-state')).toBe('checked')
    await act(async () => {
      useAppStore.setState({ ptyIdsByTabId: { 'tab-1': ['pty-current', 'pty-joined'] } })
      guardRunningTerminalClose({
        terminalTabId: 'tab-1',
        tabLabel: 'updated panes',
        onClose: nextClose
      })
    })
    expect(document.body.textContent).not.toContain('updated panes')
    await act(async () => {
      getButton('Stop and Close').click()
    })

    expect({
      settingWrites: updateSettings.mock.calls.length,
      firstCloses: firstClose.mock.calls.length,
      firstCancels: firstCancel.mock.calls.length,
      unseenCloses: nextClose.mock.calls.length
    }).toEqual({ settingWrites: 0, firstCloses: 0, firstCancels: 1, unseenCloses: 0 })
    expect(document.body.textContent).toContain('updated panes')
    expect(getCheckbox().getAttribute('data-state')).toBe('unchecked')

    // Even a checked opt-out must obey the inter-request protection for a just-revealed subject.
    await act(async () => {
      getCheckbox().click()
    })
    expect(getCheckbox().getAttribute('data-state')).toBe('checked')
    await act(async () => {
      getButton('Stop and Close').click()
    })
    expect(updateSettings).not.toHaveBeenCalled()
    expect(nextClose).not.toHaveBeenCalled()

    advancePastGuard()
    await act(async () => {
      getCheckbox().click()
    })
    await act(async () => {
      getButton('Stop and Close').click()
    })
    expect(nextClose).toHaveBeenCalledOnce()
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('cannot opt out from a PTY-exited tab while an unrelated close is queued', async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)
    const retiredClose = vi.fn()
    const retiredCancel = vi.fn()
    const nextClose = vi.fn()
    const leafId = '11111111-1111-4111-8111-111111111111'
    useAppStore.setState({
      updateSettings,
      tabsByWorktree: {
        'wt-1': [
          makeTerminalTab({ id: 'tab-1', worktreeId: 'wt-1', ptyId: 'pty-exiting' }),
          makeTerminalTab({ id: 'tab-2', worktreeId: 'wt-1', ptyId: 'pty-unrelated' })
        ]
      },
      ptyIdsByTabId: { 'tab-1': ['pty-exiting'], 'tab-2': ['pty-unrelated'] },
      terminalLayoutsByTabId: {
        'tab-1': {
          root: { type: 'leaf', leafId },
          activeLeafId: leafId,
          expandedLeafId: null,
          ptyIdsByLeafId: { [leafId]: 'pty-exiting' }
        }
      }
    })
    vi.mocked(TerminalInspection.inspectRuntimeTerminalProcess).mockResolvedValue({
      foregroundProcess: 'sleep',
      hasChildProcesses: true
    })
    await mountDialog()

    await act(async () => {
      guardRunningTerminalClose({
        terminalTabId: 'tab-1',
        tabLabel: 'exiting shell',
        onClose: retiredClose,
        onCancel: retiredCancel
      })
    })
    await act(async () => {
      getCheckbox().click()
    })
    expect(getCheckbox().getAttribute('data-state')).toBe('checked')
    await act(async () => {
      guardRunningTerminalClose({
        terminalTabId: 'tab-2',
        tabLabel: 'unrelated terminal',
        onClose: nextClose
      })
    })
    await act(async () => {
      // This is the normal local lifecycle route used by handlePtyExit, not an alternate close prompt.
      closeTerminalTab('tab-1', { reason: 'pty-exit', lifecyclePtyId: 'pty-exiting' })
    })
    const retiredState = useAppStore.getState()
    expect(retiredState.tabsByWorktree['wt-1']?.map(({ id }) => id)).toEqual(['tab-2'])
    expect(retiredState.ptyIdsByTabId['tab-1']).toBeUndefined()
    expect(retiredState.terminalLayoutsByTabId['tab-1']).toBeUndefined()
    expect(document.body.textContent).toContain('exiting shell')
    expect(document.body.textContent).not.toContain('unrelated terminal')
    await act(async () => {
      getButton('Stop and Close').click()
    })

    expect({
      settingWrites: updateSettings.mock.calls.length,
      retiredCloses: retiredClose.mock.calls.length,
      retiredCancels: retiredCancel.mock.calls.length,
      unseenCloses: nextClose.mock.calls.length
    }).toEqual({ settingWrites: 0, retiredCloses: 0, retiredCancels: 1, unseenCloses: 0 })
    expect(document.body.textContent).toContain('unrelated terminal')
    expect(getCheckbox().getAttribute('data-state')).toBe('unchecked')
    advancePastGuard()
    await act(async () => {
      getCheckbox().click()
    })
    expect(getCheckbox().getAttribute('data-state')).toBe('checked')
    await act(async () => {
      getButton('Stop and Close').click()
    })
    expect(nextClose).toHaveBeenCalledOnce()
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      skipCloseTerminalWithRunningProcessConfirm: true
    })
  })

  it('drops a queued prompt once the user opts out of asking again', async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined)
    const onConfirm = vi.fn()
    const nextOnConfirm = vi.fn()

    await renderDialog({ onConfirm }, updateSettings)
    await act(async () => {
      useRunningTerminalCloseConfirmStore.getState().requestRunningTerminalCloseConfirm({
        terminalTabId: 'tab-2',
        tabLabel: 'build watcher',
        copyKind: 'command',
        onConfirm: nextOnConfirm
      })
    })

    await act(async () => {
      getCheckbox().click()
    })
    await act(async () => {
      getButton('Stop and Close').click()
    })

    expect(updateSettings).toHaveBeenCalledWith({
      skipCloseTerminalWithRunningProcessConfirm: true
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(nextOnConfirm).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).not.toContain('build watcher')
  })

  it('cancels without closing and shows the next queued tab', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const nextOnConfirm = vi.fn()
    const updateSettings = vi.fn().mockResolvedValue(undefined)

    await renderDialog({ onConfirm, onCancel }, updateSettings)
    await act(async () => {
      useRunningTerminalCloseConfirmStore.getState().requestRunningTerminalCloseConfirm({
        terminalTabId: 'tab-2',
        tabLabel: 'build watcher',
        copyKind: 'command',
        onConfirm: nextOnConfirm
      })
    })

    await act(async () => {
      getButton('Cancel').click()
    })

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('build watcher')

    advancePastGuard()
    await act(async () => {
      getButton('Stop and Close').click()
    })

    expect(nextOnConfirm).toHaveBeenCalledTimes(1)
  })
})
