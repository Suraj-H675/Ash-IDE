import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mainI18n, prepareEarlyMainUiLanguage } from '../i18n/main-i18n'

type Display = { workArea: { x: number; y: number; width: number; height: number } }
type DashboardHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown

const {
  instances,
  BrowserWindowMock,
  nativeThemeMock,
  appOnMock,
  appRemoveListenerMock,
  getAllDisplaysMock,
  installNavigationPolicyMock,
  sendToTrustedUIRendererMock,
  dashboardIpcHandlers,
  dashboardPublisher,
  appMock
} = vi.hoisted(() => {
  const created: FakeWindow[] = []

  class FakeWindow {
    options: Electron.BrowserWindowConstructorOptions
    private handlers: Record<string, ((...args: unknown[]) => void)[]> = {}
    private onceHandlers: Record<string, ((...args: unknown[]) => void)[]> = {}
    destroyed = false
    minimized = false
    maximized = false
    fullscreen = false
    focused = false
    zoomLevel = 0
    private webContentsHandlers: Record<string, ((...args: unknown[]) => void)[]> = {}
    webContents = {
      id: created.length + 1,
      send: vi.fn(),
      isDestroyed: () => this.destroyed,
      isCrashed: () => false,
      session: {
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn()
      },
      on: (event: string, cb: (...args: unknown[]) => void) => {
        ;(this.webContentsHandlers[event] ||= []).push(cb)
      },
      setZoomLevel: vi.fn((level: number) => {
        this.zoomLevel = level
      }),
      getZoomLevel: vi.fn(() => this.zoomLevel)
    }
    emitWebContents(event: string, ...args: unknown[]): void {
      for (const cb of this.webContentsHandlers[event] ?? []) {
        cb(...args)
      }
    }
    bounds = { x: 100, y: 100, width: 960, height: 720 }
    setTitle = vi.fn((title: string) => {
      this.options.title = title
    })
    focus = vi.fn()
    show = vi.fn()
    restore = vi.fn(() => {
      this.minimized = false
    })
    loadURL = vi.fn()
    loadFile = vi.fn()
    close = vi.fn(() => {
      this.emit('close')
      this.destroyed = true
      this.emit('closed')
    })

    constructor(options: Electron.BrowserWindowConstructorOptions) {
      this.options = options
      created.push(this)
    }

    on(event: string, cb: (...args: unknown[]) => void): this {
      ;(this.handlers[event] ||= []).push(cb)
      return this
    }

    once(event: string, cb: (...args: unknown[]) => void): this {
      ;(this.onceHandlers[event] ||= []).push(cb)
      return this
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of this.handlers[event] ?? []) {
        cb(...args)
      }
      for (const cb of this.onceHandlers[event] ?? []) {
        cb(...args)
      }
    }

    isDestroyed(): boolean {
      return this.destroyed
    }
    isFocused(): boolean {
      return this.focused
    }
    isMinimized(): boolean {
      return this.minimized
    }
    isMaximized(): boolean {
      return this.maximized
    }
    isFullScreen(): boolean {
      return this.fullscreen
    }
    getBounds(): { x: number; y: number; width: number; height: number } {
      return this.bounds
    }
  }

  return {
    instances: created,
    BrowserWindowMock: FakeWindow,
    nativeThemeMock: { shouldUseDarkColors: true },
    appOnMock: vi.fn(),
    appRemoveListenerMock: vi.fn(),
    getAllDisplaysMock: vi.fn((): Display[] => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } }
    ]),
    installNavigationPolicyMock: vi.fn(),
    sendToTrustedUIRendererMock: vi.fn(),
    dashboardIpcHandlers: new Map<string, DashboardHandler>(),
    dashboardPublisher: {},
    appMock: { isPackaged: true }
  }
})

// Expose constructor getAllWindows for broadcasting to this test's instances.
;(BrowserWindowMock as unknown as { getAllWindows: () => unknown[] }).getAllWindows = () =>
  instances

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: DashboardHandler) =>
      dashboardIpcHandlers.set(channel, handler),
    removeHandler: (channel: string) => dashboardIpcHandlers.delete(channel)
  },
  app: {
    on: appOnMock,
    removeListener: appRemoveListenerMock,
    get isPackaged() {
      return appMock.isPackaged
    }
  },
  BrowserWindow: BrowserWindowMock,
  nativeTheme: nativeThemeMock,
  screen: { getAllDisplays: getAllDisplaysMock }
}))

vi.mock('../ipc/ui', () => ({
  sendToTrustedUIRenderer: sendToTrustedUIRendererMock,
  isTrustedUIRenderer: (sender: unknown) => sender === dashboardPublisher
}))
vi.mock('./privileged-window-navigation', () => ({
  installPrivilegedWindowNavigationPolicy: installNavigationPolicyMock
}))

import {
  createOrFocusDashboardPopout,
  closeDashboardPopout,
  getDashboardPopoutWindow,
  isDashboardPopoutRenderer,
  resumeDashboardPopoutBoundsPersistence,
  zoomDashboardPopoutIfFocused
} from './dashboard-popout-window'
import { readBrowserClientHostIdArgument } from '../../shared/browser/client-hosting/browser-client-host-id-argument'
import { registerDashboardPopoutHandlers } from '../ipc/dashboard-popout'
import { hasWslHostsServeOnlyArgument } from '../../shared/wsl-host-internal-gate'
import {
  configureWslHostsGate,
  resetWslHostsGateForTests
} from '../wsl/host-lifecycle/wsl-host-gate'

type FakeWindow = InstanceType<typeof BrowserWindowMock>

function makeStore(ui: Record<string, unknown> = {}): {
  getUI: () => Record<string, unknown>
  updateUI: ReturnType<typeof vi.fn>
  onUIChanged: ReturnType<typeof vi.fn>
  emitUIChanged: (next: Record<string, unknown>) => void
  uiChangeUnsubscribe: ReturnType<typeof vi.fn>
} {
  const listeners: ((next: Record<string, unknown>) => void)[] = []
  const uiChangeUnsubscribe = vi.fn()
  return {
    getUI: () => ui,
    updateUI: vi.fn(),
    onUIChanged: vi.fn((listener: (next: Record<string, unknown>) => void) => {
      listeners.push(listener)
      return uiChangeUnsubscribe
    }),
    emitUIChanged: (next) => {
      for (const listener of listeners) {
        listener(next)
      }
    },
    uiChangeUnsubscribe
  }
}

const RENDERER_URL = 'http://localhost:5173'

// These cases exercise foreground behavior against Electron mocks.
beforeEach(() => {
  vi.stubEnv('ORCA_BACKGROUND_LAUNCH', undefined)
  vi.stubEnv('ORCA_E2E_HEADLESS', undefined)
  vi.stubEnv('ORCA_E2E_HEADFUL', undefined)
})
afterEach(() => vi.unstubAllEnvs())

describe('createOrFocusDashboardPopout', () => {
  beforeEach(() => {
    instances.length = 0
    appMock.isPackaged = true
    vi.stubEnv('ELECTRON_RENDERER_URL', '')
    getAllDisplaysMock.mockReturnValue([{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }])
  })

  afterEach(() => {
    // Reset the module-level singleton between tests.
    closeDashboardPopout()
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  it('keeps the same popout registered while Electron can still veto closing it', () => {
    const old = createOrFocusDashboardPopout(null)
    const first = instances[0]
    first.close.mockImplementationOnce(() => {
      first.emit('close')
    })
    try {
      closeDashboardPopout()
      expect(first.close).toHaveBeenCalledOnce()
      first.emitWebContents('will-prevent-unload')
      expect(getDashboardPopoutWindow()).toBe(old)
      expect(createOrFocusDashboardPopout(null)).toBe(old)
      expect(instances).toHaveLength(1)
      expect(sendToTrustedUIRendererMock.mock.calls).toEqual([
        ['dashboard:popoutStreamChanged', first.webContents.id]
      ])
    } finally {
      if (!first.destroyed) {
        first.close()
      }
    }
    expect(getDashboardPopoutWindow()).toBeNull()
    expect(sendToTrustedUIRendererMock).toHaveBeenLastCalledWith(
      'dashboard:popoutStreamChanged',
      null
    )
  })

  it('retires old snapshots before reopening and ignores the old window’s delayed closed event', () => {
    createOrFocusDashboardPopout(null)
    const first = instances[0]
    first.destroyed = true
    const next = createOrFocusDashboardPopout(null)
    first.emit('closed')
    expect(getDashboardPopoutWindow()).toBe(next)
    expect(sendToTrustedUIRendererMock.mock.calls).toEqual([
      ['dashboard:popoutStreamChanged', first.webContents.id],
      ['dashboard:popoutStreamChanged', null],
      ['dashboard:popoutStreamChanged', instances[1].webContents.id]
    ])
    expect(instances).toHaveLength(2)
  })

  it.each([false, true])(
    'never replays a prior Dashboard stream after close (successor already open: %s)',
    (alreadyOpen) => {
      const settingsStore = {
        getSettings: () => ({ experimentalAgentDashboardPopout: true }),
        onSettingsChanged: vi.fn()
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The actual relay handlers exercised here use only settings observation and read; window fixtures are opened with no Store.
      registerDashboardPopoutHandlers(settingsStore as never)
      const publish = dashboardIpcHandlers.get('dashboard:publishSnapshot')
      const request = dashboardIpcHandlers.get('dashboard:requestSnapshot')
      const stream = dashboardIpcHandlers.get('dashboard:getPopoutStreamId')
      if (!publish || !request || !stream) {
        throw new Error('Missing production Dashboard relay handlers')
      }
      createOrFocusDashboardPopout(null)
      const { webContents: first } = instances[0]
      expect(stream({ sender: dashboardPublisher })).toBe(first.id)
      const snapshot = { generatedAt: 1, cards: [] }
      publish({ sender: dashboardPublisher }, snapshot, first.id)
      expect(first.send).toHaveBeenCalledWith('dashboard:snapshot', snapshot)
      closeDashboardPopout()
      expect(stream({ sender: dashboardPublisher })).toBeNull()
      if (alreadyOpen) {
        createOrFocusDashboardPopout(null)
      }
      // Model only the delayed delivery; run the registered IPC handlers and native-window owner code.
      publish({ sender: dashboardPublisher }, { generatedAt: 2, cards: [] }, first.id)
      if (!alreadyOpen) {
        createOrFocusDashboardPopout(null)
      }
      const { webContents: second } = instances[1]
      expect(stream({ sender: dashboardPublisher })).toBe(second.id)
      expect(stream({ sender: first })).toBeNull()
      request({ sender: second })
      expect(second.send).not.toHaveBeenCalled()
      const current = { generatedAt: 3, cards: [], repoIconsByRepoId: { current: null } }
      publish({ sender: first }, current, second.id)
      expect(second.send).not.toHaveBeenCalled()
      publish({ sender: dashboardPublisher }, current, second.id)
      expect(second.send).toHaveBeenCalledExactlyOnceWith('dashboard:snapshot', current)

      const sparse = { generatedAt: 4, cards: [] }
      publish({ sender: dashboardPublisher }, sparse, second.id)
      expect(second.send).toHaveBeenLastCalledWith('dashboard:snapshot', sparse)
      request({ sender: second })
      expect(second.send).toHaveBeenLastCalledWith('dashboard:snapshot', {
        ...sparse,
        repoIconsByRepoId: current.repoIconsByRepoId
      })
    }
  )

  it('prepares the English title and unsubscribes when closed', async () => {
    // SAFETY: The fixture implements the Store methods exercised by the popout.
    createOrFocusDashboardPopout(makeStore() as never)
    const win = instances[0]
    try {
      await mainI18n.changeLanguage('es')
      await prepareEarlyMainUiLanguage()
      expect(win.options.title).toBe('Orca Agent Dashboard')
      closeDashboardPopout()
      win.setTitle.mockClear()
      await mainI18n.changeLanguage('es')
      expect(win.setTitle).not.toHaveBeenCalled()
    } finally {
      await prepareEarlyMainUiLanguage()
    }
  })

  it('lets its preload expose saved WSL hosts in serve-only, and passes nothing otherwise', () => {
    vi.stubEnv('ORCA_INTERNAL_WSL_HOSTS', undefined)
    createOrFocusDashboardPopout(makeStore() as never)
    expect(instances[0].options.webPreferences?.additionalArguments).toBeUndefined()
    closeDashboardPopout()

    configureWslHostsGate({ hasSavedWslHost: () => true, hasWslMoveCutover: () => false })
    try {
      createOrFocusDashboardPopout(makeStore() as never)
      expect(
        hasWslHostsServeOnlyArgument(instances[1].options.webPreferences?.additionalArguments ?? [])
      ).toBe(true)
    } finally {
      resetWslHostsGateForTests()
    }
  })

  it('creates a native-frame window with the shared preload and no webview surface', () => {
    createOrFocusDashboardPopout(makeStore() as never)

    expect(instances).toHaveLength(1)
    const opts = instances[0].options
    expect(opts.title).toBe('Orca Agent Dashboard')
    expect(opts.minWidth).toBe(480)
    expect(opts.minHeight).toBe(360)
    // Native frame: neither a custom titleBarStyle nor frame:false is set.
    expect(opts.titleBarStyle).toBeUndefined()
    expect(opts.frame).toBeUndefined()
    expect(opts.backgroundColor).toBe('#0a0a0a')
    expect(opts.webPreferences?.sandbox).toBe(true)
    expect(opts.webPreferences?.partition).toBe('orca-dashboard-popout')
    expect(opts.webPreferences?.webviewTag).toBe(false)
    expect(opts.webPreferences?.preload).toMatch(/preload[\\/]index\.js$/)
    // No guests run here; omit host identity so every client-placed page stays mirrored.
    expect(
      readBrowserClientHostIdArgument(opts.webPreferences?.additionalArguments ?? [])
    ).toBeNull()
    expect(installNavigationPolicyMock).toHaveBeenCalledWith(instances[0].webContents)
    const { session } = instances[0].webContents
    expect(session.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
    expect(session.setPermissionCheckHandler).toHaveBeenCalledTimes(1)

    const permissionCallback = vi.fn()
    session.setPermissionRequestHandler.mock.calls[0][0](null, 'notifications', permissionCallback)
    expect(permissionCallback).toHaveBeenCalledWith(false)
    expect(session.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith(
      'dashboard:popoutStreamChanged',
      instances[0].webContents.id
    )
  })

  it('shows the window on ready-to-show', () => {
    createOrFocusDashboardPopout(makeStore() as never)
    const win = instances[0]
    expect(win.show).not.toHaveBeenCalled()
    win.emit('ready-to-show')
    expect(win.show).toHaveBeenCalledTimes(1)
  })

  it('loads the prod file entry', () => {
    createOrFocusDashboardPopout(makeStore() as never)
    const win = instances[0]
    expect(win.loadURL).not.toHaveBeenCalled()
    expect(win.loadFile).toHaveBeenCalledTimes(1)
    const [file, options] = win.loadFile.mock.calls[0]
    expect(String(file)).toMatch(/renderer[\\/]popout\.html$/)
    expect(options).toBeUndefined()
  })

  it('loads the dev server URL when in dev', () => {
    appMock.isPackaged = false
    vi.stubEnv('ELECTRON_RENDERER_URL', RENDERER_URL)
    createOrFocusDashboardPopout(makeStore() as never)
    const win = instances[0]
    expect(win.loadFile).not.toHaveBeenCalled()
    expect(win.loadURL).toHaveBeenCalledWith(`${RENDERER_URL}/popout.html`)
  })

  it('focuses the existing window instead of creating a second one', () => {
    const store = makeStore()
    const first = createOrFocusDashboardPopout(store as never)
    const second = createOrFocusDashboardPopout(store as never)
    expect(instances).toHaveLength(1)
    expect(second).toBe(first)
    expect(instances[0].focus).toHaveBeenCalledTimes(1)
  })

  it('trusts only the live popout webContents', () => {
    const win = createOrFocusDashboardPopout(makeStore() as never) as unknown as FakeWindow
    expect(isDashboardPopoutRenderer(win.webContents as never)).toBe(true)
    expect(isDashboardPopoutRenderer({ id: win.webContents.id } as never)).toBe(false)
    win.destroyed = true
    expect(isDashboardPopoutRenderer(win.webContents as never)).toBe(false)
  })

  it('restores a minimized window when re-requested', () => {
    const store = makeStore()
    const win = createOrFocusDashboardPopout(store as never) as unknown as FakeWindow
    win.minimized = true
    createOrFocusDashboardPopout(store as never)
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
  })

  it('restores valid persisted bounds', () => {
    const store = makeStore({
      dashboardPopoutBounds: { x: 200, y: 150, width: 1000, height: 800 }
    })
    createOrFocusDashboardPopout(store as never)
    const opts = instances[0].options
    expect(opts.x).toBe(200)
    expect(opts.y).toBe(150)
    expect(opts.width).toBe(1000)
    expect(opts.height).toBe(800)
  })

  it('discards off-screen persisted bounds and falls back to defaults', () => {
    getAllDisplaysMock.mockReturnValue([{ workArea: { x: 0, y: 0, width: 800, height: 600 } }])
    const store = makeStore({
      dashboardPopoutBounds: { x: 5000, y: 5000, width: 1000, height: 800 }
    })
    createOrFocusDashboardPopout(store as never)
    const opts = instances[0].options
    expect(opts.x).toBeUndefined()
    expect(opts.y).toBeUndefined()
    expect(opts.width).toBe(960)
    expect(opts.height).toBe(720)
  })

  it('persists bounds on resize after the debounce, guarding near-minimum sizes', () => {
    vi.useFakeTimers()
    try {
      const store = makeStore()
      const win = createOrFocusDashboardPopout(store as never) as unknown as FakeWindow

      win.bounds = { x: 10, y: 10, width: 1200, height: 900 }
      win.emit('resize')
      vi.advanceTimersByTime(500)
      expect(store.updateUI).toHaveBeenCalledWith({
        dashboardPopoutBounds: { x: 10, y: 10, width: 1200, height: 900 }
      })

      store.updateUI.mockClear()
      win.bounds = { x: 10, y: 10, width: 100, height: 100 }
      win.emit('resize')
      vi.advanceTimersByTime(500)
      expect(store.updateUI).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps saving bounds after a vetoed quit and freezes them only on an allowed quit', () => {
    vi.useFakeTimers()
    try {
      const store = makeStore()
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The window fixture reads getUI, updateUI, and onUIChanged supplied by this store.
      createOrFocusDashboardPopout(store as never)
      const win = instances[0]
      const freeze = appOnMock.mock.calls.find(([event]) => event === 'before-quit')?.[1]
      expect(freeze).toBeTypeOf('function')
      freeze({ defaultPrevented: true })
      win.bounds = { x: 10, y: 20, width: 1200, height: 900 }
      win.emit('resize')
      vi.advanceTimersByTime(500)
      expect(store.updateUI).toHaveBeenCalledWith({
        dashboardPopoutBounds: { x: 10, y: 20, width: 1200, height: 900 }
      })

      store.updateUI.mockClear()
      freeze({ defaultPrevented: false })
      win.emit('resize')
      vi.advanceTimersByTime(500)
      expect(store.updateUI).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers an immediately closed popout at its latest visible size', () => {
    vi.useFakeTimers()
    try {
      const store = makeStore()
      createOrFocusDashboardPopout(store as never)
      const win = instances[0]
      const resized = { x: 60, y: 30, width: 1152, height: 750 }
      win.bounds = resized
      win.emit('resize')
      vi.advanceTimersByTime(100)
      expect(store.updateUI).not.toHaveBeenCalled()
      closeDashboardPopout()
      expect(store.updateUI).toHaveBeenCalledExactlyOnceWith({ dashboardPopoutBounds: resized })
      win.bounds = { ...resized, width: 80 }
      win.emit('resize')
      vi.advanceTimersByTime(600)
      expect(store.updateUI).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not store the maximized rectangle as the normal popout size on close', () => {
    vi.useFakeTimers()
    try {
      const store = makeStore({
        dashboardPopoutBounds: { x: 60, y: 30, width: 1152, height: 750 }
      })
      createOrFocusDashboardPopout(store as never)
      const win = instances[0]
      win.maximized = true
      win.bounds = { x: 0, y: 0, width: 1920, height: 1080 }
      win.emit('resize')
      closeDashboardPopout()
      expect(store.updateUI).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds the pending popout size until close, not before the workbench can veto quit', () => {
    vi.useFakeTimers()
    try {
      const store = makeStore()
      createOrFocusDashboardPopout(store as never)
      const win = instances[0]
      const resized = { x: 120, y: 96, width: 1100, height: 760 }
      const beforeQuit = appOnMock.mock.calls.find(([event]) => event === 'before-quit')?.[1]
      expect(beforeQuit).toBeTypeOf('function')
      win.bounds = resized
      win.emit('resize')
      beforeQuit({ defaultPrevented: false })
      vi.advanceTimersByTime(700)
      expect(store.updateUI).not.toHaveBeenCalled()
      closeDashboardPopout()
      expect(store.updateUI).toHaveBeenCalledExactlyOnceWith({ dashboardPopoutBounds: resized })
    } finally {
      vi.useRealTimers()
    }
  })

  it('resumes pending bounds when the workbench cancels quit', () => {
    vi.useFakeTimers()
    try {
      const store = makeStore()
      createOrFocusDashboardPopout(store as never)
      const win = instances[0]
      const resized = { x: 120, y: 96, width: 1100, height: 760 }
      const beforeQuit = appOnMock.mock.calls.find(([event]) => event === 'before-quit')?.[1]
      expect(beforeQuit).toBeTypeOf('function')
      win.bounds = resized
      win.emit('resize')
      beforeQuit({ defaultPrevented: false })
      vi.advanceTimersByTime(600)
      expect(store.updateUI).not.toHaveBeenCalled()
      resumeDashboardPopoutBoundsPersistence()
      vi.advanceTimersByTime(500)
      expect(store.updateUI).toHaveBeenCalledExactlyOnceWith({ dashboardPopoutBounds: resized })
    } finally {
      vi.useRealTimers()
    }
  })

  it('closeDashboardPopout closes an open window', () => {
    createOrFocusDashboardPopout(makeStore() as never)
    const win = instances[0]
    closeDashboardPopout()
    expect(win.close).toHaveBeenCalledTimes(1)
  })

  it('applies the persisted app zoom level on dom-ready', () => {
    const store = makeStore({ uiZoomLevel: 1.5 })
    const win = createOrFocusDashboardPopout(store as never) as unknown as FakeWindow
    expect(win.webContents.setZoomLevel).not.toHaveBeenCalled()
    win.emitWebContents('dom-ready')
    expect(win.webContents.setZoomLevel).toHaveBeenCalledWith(1.5)
  })

  it('follows app zoom changes while open and unsubscribes on close', () => {
    const store = makeStore({ uiZoomLevel: 0 })
    const win = createOrFocusDashboardPopout(store as never) as unknown as FakeWindow

    store.emitUIChanged({ uiZoomLevel: 2 })
    expect(win.webContents.setZoomLevel).toHaveBeenCalledWith(2)

    // An unchanged app zoom must preserve window-local zoom.
    win.webContents.setZoomLevel.mockClear()
    store.emitUIChanged({ uiZoomLevel: 2 })
    expect(win.webContents.setZoomLevel).not.toHaveBeenCalled()

    win.emit('closed')
    expect(store.uiChangeUnsubscribe).toHaveBeenCalledTimes(1)
  })

  it('zoomDashboardPopoutIfFocused steps the popout zoom only while focused', () => {
    expect(zoomDashboardPopoutIfFocused('in')).toBe(false)

    const store = makeStore()
    const win = createOrFocusDashboardPopout(store as never) as unknown as FakeWindow
    expect(zoomDashboardPopoutIfFocused('in')).toBe(false)
    expect(win.zoomLevel).toBe(0)

    win.focused = true
    expect(zoomDashboardPopoutIfFocused('in')).toBe(true)
    expect(win.zoomLevel).toBe(0.5)
    expect(zoomDashboardPopoutIfFocused('out')).toBe(true)
    expect(win.zoomLevel).toBe(0)

    win.zoomLevel = 5
    expect(zoomDashboardPopoutIfFocused('in')).toBe(true)
    expect(win.zoomLevel).toBe(5)

    expect(zoomDashboardPopoutIfFocused('reset')).toBe(true)
    expect(win.zoomLevel).toBe(0)
  })

  it('handles the zoom-in chord via before-input-event and ignores other keys', () => {
    const store = makeStore()
    const win = createOrFocusDashboardPopout(store as never) as unknown as FakeWindow
    const mod =
      process.platform === 'darwin'
        ? { meta: true, control: false }
        : { meta: false, control: true }

    const zoomEvent = { preventDefault: vi.fn() }
    win.emitWebContents('before-input-event', zoomEvent, {
      type: 'keyDown',
      key: '=',
      code: 'Equal',
      alt: false,
      shift: false,
      ...mod
    })
    expect(zoomEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.zoomLevel).toBe(0.5)

    const plainKeyEvent = { preventDefault: vi.fn() }
    win.emitWebContents('before-input-event', plainKeyEvent, {
      type: 'keyDown',
      key: 'a',
      code: 'KeyA',
      alt: false,
      shift: false,
      meta: false,
      control: false
    })
    expect(plainKeyEvent.preventDefault).not.toHaveBeenCalled()
    expect(win.zoomLevel).toBe(0.5)
  })

  it('handles mouse-wheel zoom requests outside before-input-event', () => {
    const win = createOrFocusDashboardPopout(makeStore() as never) as unknown as FakeWindow
    const event = { preventDefault: vi.fn() }

    win.emitWebContents('zoom-changed', event, 'in')
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.zoomLevel).toBe(0.5)

    win.emitWebContents('zoom-changed', event, 'out')
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(win.zoomLevel).toBe(0)
  })

  it('respects zoom keybinding overrides for keyboard and mouse-wheel paths', () => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: makeStore() is a partial store stub; this path only reads UI/getKeybindings, matching every other popout call here.
    createOrFocusDashboardPopout(makeStore() as never, {
      getKeybindings: () => ({
        'zoom.in': ['Mod+Y'],
        'zoom.out': []
      })
    })
    const win = instances[0]
    const mod =
      process.platform === 'darwin'
        ? { meta: true, control: false }
        : { meta: false, control: true }

    const defaultEvent = { preventDefault: vi.fn() }
    win.emitWebContents('before-input-event', defaultEvent, {
      type: 'keyDown',
      key: '=',
      code: 'Equal',
      alt: false,
      shift: false,
      ...mod
    })
    win.emitWebContents('zoom-changed', defaultEvent, 'out')
    expect(defaultEvent.preventDefault).not.toHaveBeenCalled()
    expect(win.zoomLevel).toBe(0)

    const customEvent = { preventDefault: vi.fn() }
    win.emitWebContents('before-input-event', customEvent, {
      type: 'keyDown',
      key: 'y',
      code: 'KeyY',
      alt: false,
      shift: false,
      ...mod
    })
    expect(customEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.zoomLevel).toBe(0.5)
  })
})
