// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  dispatchWindowCloseRequest,
  registerWindowCloseGuard,
  setWindowCloseRequestHandler
} from './window-close-request-coordinator'
import { useTerminalEditorCloseFoundation } from './use-terminal-editor-close-foundation'
import {
  useTerminalEditorCloseDialogActions,
  type TerminalEditorCloseDialogActionsInput
} from './use-terminal-editor-close-dialog-actions'
import { assessWindowCloseRunningWork } from './terminal/window-close-running-work'

vi.mock('./terminal/window-close-running-work', () => ({ assessWindowCloseRunningWork: vi.fn() }))
vi.mock('@/lib/shutdown-checkpoint-failure-toast', () => ({
  showShutdownCheckpointFailureToast: vi.fn()
}))

const ui = { confirmWindowClose: vi.fn(), cancelWindowClose: vi.fn() }

beforeEach(() => {
  vi.resetAllMocks()
  Object.defineProperty(window, 'api', { configurable: true, value: { ui } })
})
afterEach(() => {
  cleanup()
  setWindowCloseRequestHandler(null)
  Reflect.deleteProperty(window, 'api')
})

it('reports the exact canceled request when a pre-close guard refuses or rejects', async () => {
  const refuse = registerWindowCloseGuard(() => false)
  try {
    await dispatchWindowCloseRequest({ isQuitting: true, requestId: 11 })
    expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(11)
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
  } finally {
    refuse()
  }
  const reject = registerWindowCloseGuard(() => Promise.reject(new Error('fixture guard failed')))
  try {
    await dispatchWindowCloseRequest({ isQuitting: true, requestId: 19 })
    expect(ui.cancelWindowClose).toHaveBeenLastCalledWith(19)
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
  } finally {
    reject()
  }
})

it('reports fallback checkpoint refusal and permits a subsequent exact confirmation', async () => {
  const veto = (event: Event): void => event.preventDefault()
  window.addEventListener('beforeunload', veto)
  try {
    await dispatchWindowCloseRequest({ isQuitting: true, requestId: 23 })
    expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(23)
  } finally {
    window.removeEventListener('beforeunload', veto)
  }
  await dispatchWindowCloseRequest({ isQuitting: true, requestId: 24 })
  expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(24)
})

it('lets running-work Cancel settle the original request once, without closing', async () => {
  vi.mocked(assessWindowCloseRunningWork).mockResolvedValue({ kind: 'running' })
  const { result } = renderHook(() => useTerminalEditorCloseFoundation({ openFiles: [] }))
  await act(async () => {
    result.current.proceedToNativeWindowClose({ isQuitting: true, requestId: 32 })
  })
  expect(result.current.windowCloseDialogOpen).toBe(true)
  act(() => {
    result.current.cancelNativeWindowClose()
    result.current.cancelNativeWindowClose()
    result.current.confirmNativeWindowClose()
  })
  expect(result.current.windowCloseDialogOpen).toBe(false)
  expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(32)
  expect(ui.confirmWindowClose).not.toHaveBeenCalled()
  await act(async () => {
    result.current.proceedToNativeWindowClose({ isQuitting: false, requestId: 33 })
  })
  act(() => result.current.confirmNativeWindowClose())
  expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(33)
})

it.each([null, { isQuitting: true, requestId: 55 }])(
  'leaves the dirty file open and only cancels a real enclosing window request (%j)',
  (request) => {
    const controller: TerminalEditorCloseDialogActionsInput = {
      advanceEditorCloseQueue: vi.fn(),
      closedReactionsRef: { current: new Map() },
      inFlightSaveFileIdRef: { current: null },
      isClosingRef: { current: false },
      pendingEditorCloseQueueRef: { current: ['edited-file'] },
      queueEditorCloseRequests: vi.fn(),
      releaseCloseDialogGuardAfterDebounce: vi.fn(),
      saveDialogFileId: 'edited-file',
      setSaveDialogFileId: vi.fn(),
      settleQueuedClose: vi.fn(),
      waitForFileClosed: vi.fn(),
      windowCloseAfterDirtyRef: { current: request }
    }
    const { result } = renderHook(() => useTerminalEditorCloseDialogActions(controller))
    act(() => result.current.handleSaveDialogCancel())
    expect(controller.advanceEditorCloseQueue).not.toHaveBeenCalled()
    expect(controller.settleQueuedClose).not.toHaveBeenCalled()
    expect(controller.windowCloseAfterDirtyRef.current).toBeNull()
    if (request) {
      expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
    } else {
      expect(ui.cancelWindowClose).not.toHaveBeenCalled()
    }
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
  }
)
