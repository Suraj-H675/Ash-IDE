import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () =>
  (await import('./createMainWindow-test-harness')).electronModuleMock()
)
vi.mock('./macos-tahoe-release', async () =>
  (await import('./createMainWindow-test-harness')).macosTahoeReleaseMock()
)
vi.mock('./desktop-integration/app-icon', async () =>
  (await import('./createMainWindow-test-harness')).appIconMock()
)
vi.mock('../browser/browser-manager', async () =>
  (await import('./createMainWindow-test-harness')).browserManagerMock()
)

import { ipcMain } from 'electron'
import { createMainWindow, WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS } from './createMainWindow'
import { resetExpectedTeardownStateForTest } from '../crash-reporting/expected-teardown-state'
import { browserWindowMock, resetMainWindowMocks } from './createMainWindow-test-harness'
import { markUserQuitWindowClose } from './user-quit-window-close'
import * as dashboardPopout from './dashboard-popout-window'

type Handler = (...args: any[]) => void

function setupWindow() {
  const windowHandlers: Record<string, Handler> = {}
  const ipcHandlers: Record<string, Handler> = {}
  const mainFrame = { detached: false }
  vi.mocked(ipcMain.on).mockImplementation((channel, handler) => {
    ipcHandlers[channel] = handler
    return ipcMain
  })
  const webContents = {
    id: 42,
    mainFrame,
    on: vi.fn((event: string, handler: Handler) => {
      windowHandlers[event] = handler
    }),
    setZoomLevel: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    invalidate: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    send: vi.fn(),
    isCrashed: vi.fn(() => false)
  }
  const instance = {
    webContents,
    on: vi.fn((event: string, handler: Handler) => {
      windowHandlers[event] = handler
    }),
    isDestroyed: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    getSize: vi.fn(() => [1200, 800]),
    setSize: vi.fn(),
    maximize: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    close: vi.fn(() => windowHandlers.close({ preventDefault: vi.fn() })),
    destroy: vi.fn(),
    loadFile: vi.fn(() => Promise.resolve()),
    loadURL: vi.fn(() => Promise.resolve())
  }
  browserWindowMock.mockImplementation(function () {
    return instance
  })
  return { windowHandlers, ipcHandlers, webContents, instance, mainFrame }
}

function lastCloseRequestId(send: ReturnType<typeof vi.fn>): number {
  const requests = send.mock.calls.filter(([channel]) => channel === 'window:close-requested')
  const request: unknown = requests.at(-1)?.[1]
  return typeof request === 'object' && request !== null && 'requestId' in request
    ? Number(request.requestId)
    : -1
}

describe('serve user-Quit window close', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    resetMainWindowMocks()
    resetExpectedTeardownStateForTest()
    vi.useFakeTimers()
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    vi.useRealTimers()
  })

  it('destroys a frozen renderer after the quit ack deadline without quitting the process', async () => {
    const { windowHandlers, webContents, instance } = setupWindow()
    createMainWindow(null, { getIsQuitting: () => false })

    markUserQuitWindowClose(instance)
    windowHandlers.close({ preventDefault: vi.fn() })

    expect(webContents.send).toHaveBeenCalledWith('window:close-requested', {
      isQuitting: false,
      requestId: expect.any(Number)
    })
    await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)
    expect(instance.destroy).toHaveBeenCalledOnce()
  })

  it('leaves a responsive renderer free to veto the close', async () => {
    const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
    createMainWindow(null, { getIsQuitting: () => false })

    markUserQuitWindowClose(instance)
    windowHandlers.close({ preventDefault: vi.fn() })
    ipcHandlers['window:close-request-received']?.(
      { sender: webContents, senderFrame: mainFrame },
      lastCloseRequestId(webContents.send)
    )
    await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)

    expect(instance.destroy).not.toHaveBeenCalled()
  })

  it('retires the attached Dashboard only after the confirmed native workbench close settles', () => {
    const closeDashboard = vi
      .spyOn(dashboardPopout, 'closeDashboardPopout')
      .mockImplementation(() => {})
    try {
      const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
      createMainWindow(null, { getIsQuitting: () => false })
      const sender = { sender: webContents, senderFrame: mainFrame }

      markUserQuitWindowClose(instance)
      windowHandlers.close({ preventDefault: vi.fn() })
      ipcHandlers['window:cancel-close']?.(sender, lastCloseRequestId(webContents.send))
      expect(instance.close).not.toHaveBeenCalled()
      expect(closeDashboard).not.toHaveBeenCalled()

      markUserQuitWindowClose(instance)
      windowHandlers.close({ preventDefault: vi.fn() })
      ipcHandlers['window:confirm-close']?.(sender, lastCloseRequestId(webContents.send))
      expect(instance.close).toHaveBeenCalledOnce()
      expect(closeDashboard).not.toHaveBeenCalled()

      windowHandlers.closed()
      expect(closeDashboard).toHaveBeenCalledOnce()
    } finally {
      closeDashboard.mockRestore()
    }
  })

  it('keeps a plain window close without a deadline', async () => {
    const { windowHandlers, ipcHandlers, instance, webContents, mainFrame } = setupWindow()
    createMainWindow(null, { getIsQuitting: () => false })

    markUserQuitWindowClose(instance)
    windowHandlers.close({ preventDefault: vi.fn() })
    ipcHandlers['window:cancel-close']?.(
      { sender: webContents, senderFrame: mainFrame },
      lastCloseRequestId(webContents.send)
    )
    windowHandlers.close({ preventDefault: vi.fn() })
    // The first attempt's deadline is cleared by the veto; the second is a plain close.
    await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS * 2)

    expect(instance.destroy).not.toHaveBeenCalled()
  })

  it('cancels only the outstanding quit and still allows the next quit to be confirmed', async () => {
    const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
    let quitting = true
    const onQuitAborted = vi.fn(() => {
      quitting = false
    })
    createMainWindow(null, { getIsQuitting: () => quitting, onQuitAborted })
    const sender = { sender: webContents, senderFrame: mainFrame }
    windowHandlers.close({ preventDefault: vi.fn() })
    const first = lastCloseRequestId(webContents.send)
    windowHandlers.close({ preventDefault: vi.fn() })
    expect(lastCloseRequestId(webContents.send)).toBe(first)

    ipcHandlers['window:cancel-close']?.({ ...sender, senderFrame: {} }, first)
    expect(onQuitAborted).not.toHaveBeenCalled()
    ipcHandlers['window:cancel-close']?.(sender, first)
    ipcHandlers['window:cancel-close']?.(sender, first)
    expect(onQuitAborted).toHaveBeenCalledOnce()
    expect(instance.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)
    expect(instance.destroy).not.toHaveBeenCalled()

    quitting = true
    windowHandlers.close({ preventDefault: vi.fn() })
    const second = lastCloseRequestId(webContents.send)
    expect(second).toBeGreaterThan(first)
    ipcHandlers['window:cancel-close']?.(sender, first)
    ipcHandlers['window:confirm-close']?.(sender, first)
    expect(onQuitAborted).toHaveBeenCalledOnce()
    expect(instance.close).not.toHaveBeenCalled()
    ipcHandlers['window:confirm-close']?.(sender, second)
    expect(instance.close).toHaveBeenCalledOnce()
  })

  it('assigns a custom-window close the same request lifetime as native close', () => {
    const { windowHandlers, ipcHandlers, webContents, mainFrame } = setupWindow()
    const onQuitAborted = vi.fn()
    createMainWindow(null, { getIsQuitting: () => false, onQuitAborted })
    ipcHandlers['window:request-close']?.()
    const request = lastCloseRequestId(webContents.send)
    expect(request).toBeGreaterThan(0)
    windowHandlers.close({ preventDefault: vi.fn() })
    expect(lastCloseRequestId(webContents.send)).toBe(request)
    ipcHandlers['window:cancel-close']?.({ sender: webContents, senderFrame: mainFrame }, request)
    expect(onQuitAborted).toHaveBeenCalledOnce()
  })

  it('retires an old close when the top-level document is replaced', () => {
    const { windowHandlers, ipcHandlers, webContents, mainFrame, instance } = setupWindow()
    const onQuitAborted = vi.fn()
    createMainWindow(null, { getIsQuitting: () => true, onQuitAborted })
    windowHandlers.close({ preventDefault: vi.fn() })
    const request = lastCloseRequestId(webContents.send)
    windowHandlers['did-navigate']?.()
    ipcHandlers['window:cancel-close']?.({ sender: webContents, senderFrame: mainFrame }, request)
    ipcHandlers['window:confirm-close']?.({ sender: webContents, senderFrame: mainFrame }, request)
    expect(onQuitAborted).toHaveBeenCalledOnce()
    expect(instance.close).not.toHaveBeenCalled()
  })

  it('does not upgrade a pending Close decision into an app Quit', () => {
    const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
    let quitting = false
    const onQuitAborted = vi.fn(() => {
      quitting = false
    })
    createMainWindow(null, { getIsQuitting: () => quitting, onQuitAborted })
    ipcHandlers['window:request-close']?.()
    const request = lastCloseRequestId(webContents.send)
    ipcHandlers['window:close-request-received']?.(
      { sender: webContents, senderFrame: mainFrame },
      request
    )
    quitting = true
    windowHandlers.close({ preventDefault: vi.fn() })
    expect(onQuitAborted).toHaveBeenCalledOnce()
    expect(quitting).toBe(false)
    expect(lastCloseRequestId(webContents.send)).toBe(request)
    ipcHandlers['window:confirm-close']?.({ sender: webContents, senderFrame: mainFrame }, request)
    expect(instance.close).toHaveBeenCalledOnce()
  })

  it('does not discard a pending dialog when unrelated reload is vetoed', () => {
    const { windowHandlers, ipcHandlers, webContents, mainFrame, instance } = setupWindow()
    const onQuitAborted = vi.fn()
    createMainWindow(null, { getIsQuitting: () => false, onQuitAborted })
    windowHandlers.close({ preventDefault: vi.fn() })
    const first = lastCloseRequestId(webContents.send)
    windowHandlers['will-prevent-unload']()
    ipcHandlers['window:request-close']?.()
    expect(lastCloseRequestId(webContents.send)).toBe(first)
    ipcHandlers['window:cancel-close']?.({ sender: webContents, senderFrame: mainFrame }, first)
    expect(onQuitAborted).toHaveBeenCalledOnce()
    expect(instance.close).not.toHaveBeenCalled()
  })

  it('can reject a competing app Quit without adding a watchdog to the ordinary Close', async () => {
    const { windowHandlers, ipcHandlers, instance } = setupWindow()
    let quitting = false
    createMainWindow(null, {
      getIsQuitting: () => quitting,
      onQuitAborted: () => {
        quitting = false
      }
    })
    ipcHandlers['window:request-close']?.()
    quitting = true
    windowHandlers.close({ preventDefault: vi.fn() })
    expect(quitting).toBe(false)
    await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)
    expect(instance.destroy).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'requires a fresh receipt for serve Quit over an acknowledged Close (reply=%s)',
    async (reply) => {
      const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
      createMainWindow(null, { getIsQuitting: () => false })
      const sender = { sender: webContents, senderFrame: mainFrame }
      ipcHandlers['window:request-close']?.()
      const first = lastCloseRequestId(webContents.send)
      ipcHandlers['window:close-request-received']?.(sender, first)
      markUserQuitWindowClose(instance)
      windowHandlers.close({ preventDefault: vi.fn() })
      const probes = webContents.send.mock.calls.filter(
        ([channel]) => channel === 'window:close-receipt-requested'
      )
      expect(probes).toHaveLength(1)
      const [{ requestId, receiptId }] = probes.map(([, data]) => data)
      expect(requestId).toBe(first)
      expect(receiptId).not.toBe(first)
      expect(lastCloseRequestId(webContents.send)).toBe(first)
      ipcHandlers['window:close-request-received']?.(sender, first)
      if (reply) {
        ipcHandlers['window:close-request-received']?.(sender, first, receiptId)
      }
      await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)
      expect(instance.destroy).toHaveBeenCalledTimes(reply ? 0 : 1)
    }
  )

  it('retries the same close after the renderer starts listening, but not after receipt', () => {
    const { ipcHandlers, webContents, mainFrame } = setupWindow()
    createMainWindow(null, { getIsQuitting: () => false })
    const sender = { sender: webContents, senderFrame: mainFrame }
    ipcHandlers['window:request-close']?.()
    const first = lastCloseRequestId(webContents.send)
    ipcHandlers['window:request-close']?.()
    ipcHandlers['window:close-request-received']?.(sender, first)
    ipcHandlers['window:request-close']?.()
    const requests = webContents.send.mock.calls.filter(
      ([channel]) => channel === 'window:close-requested'
    )
    expect(requests.map(([, request]) => request.requestId)).toEqual([first, first])
  })

  it.each([false, true])(
    'retries a missed Serve Quit receipt without extending its deadline (answered=%s)',
    async (answered) => {
      const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
      createMainWindow(null, { getIsQuitting: () => false })
      const sender = { sender: webContents, senderFrame: mainFrame }
      ipcHandlers['window:request-close']?.()
      const requestId = lastCloseRequestId(webContents.send)
      markUserQuitWindowClose(instance)
      windowHandlers.close({ preventDefault: vi.fn() })
      const probeBodies = () =>
        webContents.send.mock.calls
          .filter(([channel]) => channel === 'window:close-receipt-requested')
          .map(([, body]) => body)
      const [first] = probeBodies()
      await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS - 1)
      markUserQuitWindowClose(instance)
      windowHandlers.close({ preventDefault: vi.fn() })
      expect(probeBodies()).toEqual([first, first])
      if (answered) {
        ipcHandlers['window:close-request-received']?.(sender, requestId, first.receiptId)
      }
      await vi.advanceTimersByTimeAsync(1)
      expect(instance.destroy).toHaveBeenCalledTimes(answered ? 0 : 1)
      if (!answered) {
        return
      }

      webContents.send.mockClear()
      // A receipt means the window is responsive, not that the Close was delivered.
      ipcHandlers['window:request-close']?.()
      expect(lastCloseRequestId(webContents.send)).toBe(requestId)
      ipcHandlers['window:close-request-received']?.(sender, requestId)
      markUserQuitWindowClose(instance)
      windowHandlers.close({ preventDefault: vi.fn() })
      const [next] = probeBodies()
      expect(next.requestId).toBe(requestId)
      expect(next.receiptId).toBeGreaterThan(first.receiptId)
    }
  )

  it('checks renderer liveness on another app Quit without replacing its decision', async () => {
    const { windowHandlers, ipcHandlers, webContents, instance, mainFrame } = setupWindow()
    createMainWindow(null, { getIsQuitting: () => true })
    const sender = { sender: webContents, senderFrame: mainFrame }
    windowHandlers.close({ preventDefault: vi.fn() })
    const first = lastCloseRequestId(webContents.send)
    ipcHandlers['window:close-request-received']?.(sender, first)
    windowHandlers.close({ preventDefault: vi.fn() })
    const probe = webContents.send.mock.calls.find(
      ([channel]) => channel === 'window:close-receipt-requested'
    )?.[1]
    expect(probe).toEqual({ requestId: first, receiptId: expect.any(Number) })
    expect(lastCloseRequestId(webContents.send)).toBe(first)
    ipcHandlers['window:close-request-received']?.(sender, first, probe.receiptId)
    await vi.advanceTimersByTimeAsync(WINDOW_QUIT_RENDERER_ACK_TIMEOUT_MS)
    expect(instance.destroy).not.toHaveBeenCalled()
  })
})
