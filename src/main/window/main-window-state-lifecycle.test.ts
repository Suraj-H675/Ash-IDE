import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { appMock } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  return { appMock: new EventEmitter() }
})
vi.mock('electron', () => ({ app: appMock }))
vi.mock('./foreground-activation-policy', () => ({
  isWindowlessLaunch: () => true,
  showWindowWithoutStealingFocus: vi.fn()
}))
vi.mock('./main-window-visual-lifecycle', () => ({
  MIN_WIDTH: 480,
  MIN_HEIGHT: 360,
  syncTrafficLightPosition: vi.fn()
}))

import { installMainWindowStateLifecycle } from './main-window-state-lifecycle'

beforeEach(() => {
  vi.useFakeTimers()
  appMock.removeAllListeners()
})
afterEach(() => vi.useRealTimers())

function setup() {
  const mainWindow = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      send: vi.fn(),
      setZoomLevel: vi.fn()
    }),
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 }))
  })
  const updateUI = vi.fn()
  const lifecycle = installMainWindowStateLifecycle({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: This fixture implements the window members read by the bounds lifecycle.
    mainWindow: mainWindow as never,
    revealOnDidFinishLoad: false,
    savedMaximized: false,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Bounds persistence reads only updateUI from this store fixture.
    store: { updateUI } as never
  })
  return { mainWindow, updateUI, lifecycle }
}

it('continues saving bounds after an updater quit veto and freezes them on allowed quit', async () => {
  const { mainWindow, updateUI, lifecycle } = setup()
  appMock.emit('before-quit', { defaultPrevented: true })
  expect(lifecycle.isWindowClosing()).toBe(false)
  mainWindow.emit('resize')
  await vi.advanceTimersByTimeAsync(500)
  expect(updateUI).toHaveBeenCalledWith({
    windowMaximized: false,
    windowBounds: { x: 0, y: 0, width: 1200, height: 800 }
  })

  updateUI.mockClear()
  appMock.emit('before-quit', { defaultPrevented: false })
  expect(lifecycle.isWindowClosing()).toBe(true)
  mainWindow.emit('resize')
  await vi.advanceTimersByTimeAsync(500)
  expect(updateUI).not.toHaveBeenCalled()
  lifecycle.clearInitialRevealFallbackTimer()
  lifecycle.dispose()
})

it.each([false, true])('retains a recent size on confirmed close (quit=%s)', async (quitting) => {
  const { mainWindow, updateUI, lifecycle } = setup()
  try {
    const resized = { x: 16, y: 32, width: 1400, height: 900 }
    mainWindow.getBounds.mockReturnValue(resized)
    mainWindow.emit('resize')
    vi.advanceTimersByTime(100)
    expect(updateUI).not.toHaveBeenCalled()

    if (quitting) {
      appMock.emit('before-quit', { defaultPrevented: false })
      await vi.advanceTimersByTimeAsync(500)
      expect(updateUI).not.toHaveBeenCalled()
    }
    lifecycle.freezeBoundsOnQuit(true)
    expect(updateUI).toHaveBeenCalledExactlyOnceWith({
      windowMaximized: false,
      windowBounds: resized
    })
    mainWindow.getBounds.mockReturnValue({ ...resized, width: 480 })
    mainWindow.emit('resize')
    lifecycle.freezeBoundsOnQuit()
    await vi.advanceTimersByTimeAsync(600)
    expect(updateUI).toHaveBeenCalledOnce()
  } finally {
    lifecycle.clearInitialRevealFallbackTimer()
    lifecycle.dispose()
  }
})

it.each(['minimized', 'full-screen', 'destroyed'])(
  'does not flush bounds from a %s workbench',
  async (state) => {
    const { mainWindow, updateUI, lifecycle } = setup()
    try {
      mainWindow.emit('move')
      if (state === 'minimized') {
        mainWindow.isMinimized.mockReturnValue(true)
      } else if (state === 'full-screen') {
        mainWindow.isFullScreen.mockReturnValue(true)
      } else {
        mainWindow.isDestroyed.mockReturnValue(true)
      }
      lifecycle.freezeBoundsOnQuit(true)
      await vi.advanceTimersByTimeAsync(600)
      expect(updateUI).not.toHaveBeenCalled()
    } finally {
      lifecycle.clearInitialRevealFallbackTimer()
      lifecycle.dispose()
    }
  }
)

it('resumes a pending resize when unload is vetoed', async () => {
  const { mainWindow, updateUI, lifecycle } = setup()
  try {
    mainWindow.emit('resize')
    appMock.emit('before-quit', { defaultPrevented: false })
    await vi.advanceTimersByTimeAsync(600)
    expect(updateUI).not.toHaveBeenCalled()
    lifecycle.resumeBoundsPersistence()
    await vi.advanceTimersByTimeAsync(500)
    expect(updateUI).toHaveBeenCalledExactlyOnceWith({
      windowMaximized: false,
      windowBounds: { x: 0, y: 0, width: 1200, height: 800 }
    })
  } finally {
    lifecycle.clearInitialRevealFallbackTimer()
    lifecycle.dispose()
  }
})
