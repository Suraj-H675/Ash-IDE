import { beforeEach, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => {
  const callbacks = new Map<string, (event: unknown, payload: unknown) => void>()
  return {
    callbacks,
    send: vi.fn(),
    on: vi.fn((channel: string, handler: (event: unknown, payload: unknown) => void) => {
      callbacks.set(channel, handler)
    }),
    removeListener: vi.fn((channel: string) => callbacks.delete(channel))
  }
})

vi.mock('electron', () => ({ ipcRenderer: ipc, webFrame: {} }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  ipc.callbacks.clear()
})

it('acknowledges retries but delivers only one renderer decision per close request', async () => {
  const { uiClipboardAndWindowControlsApi: ui } =
    await import('./ui-bridge-clipboard-and-window-controls')
  const request = { requestId: 41, isQuitting: false }
  ipc.callbacks.get('window:close-requested')?.({}, request)
  expect(ipc.send).not.toHaveBeenCalled()

  const onClose = vi.fn(() => {
    expect(ipc.send).toHaveBeenCalledWith('window:close-request-received', 41)
  })
  const unsubscribe = ui.onWindowCloseRequested(onClose)
  ipc.callbacks.get('window:close-requested')?.({}, request)
  ipc.callbacks.get('window:close-requested')?.({}, request)
  expect(onClose).toHaveBeenCalledExactlyOnceWith(request)
  expect(ipc.send).toHaveBeenCalledTimes(2)

  ui.cancelWindowClose(request.requestId)
  expect(ipc.send).toHaveBeenLastCalledWith('window:cancel-close', 41)
  unsubscribe()
  expect(ipc.callbacks.size).toBe(0)
})

it('answers the separate Serve Quit liveness check without opening another dialog', async () => {
  const { uiClipboardAndWindowControlsApi: ui } =
    await import('./ui-bridge-clipboard-and-window-controls')
  const onClose = vi.fn()
  const unsubscribe = ui.onWindowCloseRequested(onClose)
  const probe = ipc.callbacks.get('window:close-receipt-requested')
  probe?.({}, { requestId: 50, receiptId: 50 })
  expect(ipc.send).not.toHaveBeenCalled()
  probe?.({}, { requestId: 50, receiptId: 51 })
  expect(ipc.send).toHaveBeenCalledExactlyOnceWith('window:close-request-received', 50, 51)
  expect(onClose).not.toHaveBeenCalled()
  unsubscribe()
})
