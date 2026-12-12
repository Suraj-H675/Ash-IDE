import { app, type BrowserWindow, type Event } from 'electron'
import type { Store } from '../persistence/loading-store/store'
import { uiZoomFactorFromLevel } from '../../shared/ui-zoom-level'
import { isWindowlessLaunch, showWindowWithoutStealingFocus } from './foreground-activation-policy'
import { MIN_HEIGHT, MIN_WIDTH, syncTrafficLightPosition } from './main-window-visual-lifecycle'
import { createWindowBoundsPersistence } from './window-bounds-persistence'

export type MainWindowStateLifecycle = {
  clearInitialRevealFallbackTimer: () => void
  dispose: () => void
  freezeBoundsOnQuit: (confirmedClose?: boolean) => void
  isWindowClosing: () => boolean
  resumeBoundsPersistence: () => void
}

export function installMainWindowStateLifecycle(args: {
  mainWindow: BrowserWindow
  revealOnDidFinishLoad: boolean
  savedMaximized: boolean
  store: Store | null
}): MainWindowStateLifecycle {
  const { mainWindow, revealOnDidFinishLoad, savedMaximized, store } = args
  mainWindow.webContents.on('dom-ready', () => {
    const level = store?.getUI().uiZoomLevel ?? 0
    mainWindow.webContents.setZoomLevel(level)
    // Native traffic lights do not scale with CSS zoom; align them with the titlebar on startup.
    if (process.platform === 'darwin') {
      syncTrafficLightPosition(mainWindow, uiZoomFactorFromLevel(level))
    }
  })

  // Electron 41/macOS reemits ready-to-show for webview creation; run initial maximize only once (#591).
  let handledInitialReadyToShow = false
  let initialRevealFallbackTimer: ReturnType<typeof setTimeout> | null =
    process.platform === 'win32' || process.platform === 'linux'
      ? setTimeout(() => {
          // GPU failures can suppress ready-to-show forever on Windows/Linux; reveal the only window via fallback (#8421).
          initialRevealFallbackTimer = null
          revealInitialWindow()
        }, 10_000)
      : null
  initialRevealFallbackTimer?.unref?.()

  const clearInitialRevealFallbackTimer = (): void => {
    if (initialRevealFallbackTimer) {
      clearTimeout(initialRevealFallbackTimer)
      initialRevealFallbackTimer = null
    }
  }

  const revealInitialWindow = (): void => {
    if (mainWindow.isDestroyed()) {
      clearInitialRevealFallbackTimer()
      return
    }
    if (handledInitialReadyToShow) {
      return
    }
    handledInitialReadyToShow = true
    clearInitialRevealFallbackTimer()

    // Keep headless E2E off screen; Playwright uses CDP.
    if (isWindowlessLaunch()) {
      return
    }
    if (savedMaximized) {
      mainWindow.maximize()
    }
    showWindowWithoutStealingFocus(mainWindow)
  }
  mainWindow.on('ready-to-show', revealInitialWindow)
  if (revealOnDidFinishLoad === true) {
    mainWindow.webContents.on('did-finish-load', revealInitialWindow)
  }

  const boundsPersistence = createWindowBoundsPersistence(() => {
    if (mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isFullScreen()) {
      return
    }
    if (mainWindow.isMaximized()) {
      store?.updateUI({ windowMaximized: true })
      return
    }
    const bounds = mainWindow.getBounds()
    // Reject teardown's shrink-to-minimum bounds even after freeze races; default next launch (#1269).
    if (bounds.width <= MIN_WIDTH || bounds.height <= MIN_HEIGHT) {
      console.warn('[window] Skipping persist of near-minimum windowBounds:', bounds)
      store?.updateUI({ windowMaximized: false })
      return
    }
    store?.updateUI({ windowMaximized: false, windowBounds: bounds })
  })
  mainWindow.on('resize', boundsPersistence.schedule)
  mainWindow.on('move', boundsPersistence.schedule)

  // Updater removes close listeners; before-quit must also freeze bounds.
  const holdBoundsForQuit = (event?: Event): void => boundsPersistence.freeze('hold', event)
  app.on('before-quit', holdBoundsForQuit)

  mainWindow.on('maximize', () => {
    if (boundsPersistence.isFrozen()) {
      return
    }
    store?.updateUI({ windowMaximized: true })
    mainWindow.webContents.send('window:maximize-changed', true)
  })
  mainWindow.on('unmaximize', () => {
    if (boundsPersistence.isFrozen()) {
      return
    }
    mainWindow.webContents.send('window:maximize-changed', false)
    const bounds = mainWindow.getBounds()
    // Teardown unmaximize can emit minimum bounds; apply the same persistence guard.
    if (bounds.width <= MIN_WIDTH || bounds.height <= MIN_HEIGHT) {
      console.warn('[window] Skipping unmaximize-time persist of near-min bounds:', bounds)
      store?.updateUI({ windowMaximized: false })
      return
    }
    store?.updateUI({ windowMaximized: false, windowBounds: bounds })
  })

  mainWindow.on('enter-full-screen', () => {
    mainWindow.webContents.send('window:fullscreen-changed', true)
  })

  mainWindow.on('leave-full-screen', () => {
    mainWindow.webContents.send('window:fullscreen-changed', false)
  })

  return {
    clearInitialRevealFallbackTimer,
    dispose: () => {
      boundsPersistence.dispose()
      app.removeListener('before-quit', holdBoundsForQuit)
    },
    freezeBoundsOnQuit: (confirmedClose) =>
      boundsPersistence.freeze(confirmedClose ? 'save' : 'discard'),
    isWindowClosing: boundsPersistence.isFrozen,
    resumeBoundsPersistence: boundsPersistence.resume
  }
}
