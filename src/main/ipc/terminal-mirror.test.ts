import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { PassiveTerminalMirror } from '../runtime/terminal/view/runtime-terminal-view-subscribers'
import { registerTerminalMirrorHandlers, TERMINAL_MIRROR_START_TIMEOUT_MS } from './terminal-mirror'
import {
  TERMINAL_MIRROR_PAINT_TIMEOUT_MS,
  TERMINAL_MIRROR_SAMPLE_INTERVAL_MS
} from './terminal-mirror-feed'

type Invoke = (event: unknown, ...args: unknown[]) => unknown

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Invoke>(),
  listeners: new Map<string, Invoke>(),
  windows: [] as unknown[],
  trusted: {} as unknown,
  read: vi.fn(),
  report: vi.fn(),
  endpointLoss: undefined as ((event: { id: string }) => void) | undefined
}))

vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: {
    handle: (channel: string, fn: Invoke) => mocks.handlers.set(channel, fn),
    on: (channel: string, fn: Invoke) => mocks.listeners.set(channel, fn)
  },
  BrowserWindow: class extends EventEmitter {
    constructor(readonly options: unknown) {
      super()
      mocks.windows.push(this)
    }
    destroyed = false
    focus = vi.fn()
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { detached: false, url: '', send: vi.fn() },
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => this.destroyed,
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }
    })
    async loadFile(path: string) {
      this.webContents.mainFrame.url = pathToFileURL(path).href
      this.webContents.emit('did-navigate')
    }
    destroy() {
      this.destroyed = true
      this.webContents.emit('destroyed')
      this.emit('closed')
    }
    removeMenu() {}
    isDestroyed() {
      return this.destroyed
    }
  }
}))

vi.mock('./ui', () => ({
  isRegisteredWorkbenchMainFrameEvent: (event: unknown) => event === mocks.trusted
}))
vi.mock('./pty/provider/registry', () => {
  const provider = {
    getAttachedLiveScreen: (...args: unknown[]) => mocks.read(...args),
    onWriteUnavailable: (callback: typeof mocks.endpointLoss) => {
      mocks.endpointLoss = callback
      return () => {
        mocks.endpointLoss = undefined
      }
    }
  }
  return { getLocalPtyProvider: () => provider, resolvePtyExecutionHost: () => 'local' }
})

const paneKey = 'tab-a:4ac42075-c0ee-4bdc-9b2e-f50a99e98813'
const secondPaneKey = 'tab-b:2ba5a44b-ad3f-42f8-80f8-785dbc557695'
vi.mock('./pty/pane/key-state', () => ({
  isValidPaneKey: (key: unknown) => key === paneKey || key === secondPaneKey
}))

beforeEach(() => {
  vi.useFakeTimers()
  mocks.trusted = { sender: new EventEmitter(), senderFrame: {} }
  mocks.windows.length = 0
  mocks.handlers.clear()
  mocks.listeners.clear()
  mocks.read.mockReset()
  mocks.report.mockReset()
})
afterEach(() => vi.useRealTimers())

function fixture() {
  let notifyData: () => void = () => {}
  const releaseRaw = vi.fn()
  const releaseOutput = vi.fn()
  const abort = new AbortController()
  const source = {
    ptyId: 'pty-a',
    incarnationId: 'inc-a',
    signal: abort.signal,
    isCurrent: () => !abort.signal.aborted
  }
  const runtime = {
    captureLocalTerminalMirrorSource: vi.fn((key, id) =>
      key === paneKey && id === source.ptyId ? source : null
    ),
    registerPassiveTerminalMirror: vi.fn(
      (_id: string, _mirror: PassiveTerminalMirror) => releaseRaw
    ),
    registerRawTerminalViewSubscriber: vi.fn(() => releaseRaw),
    subscribeToTerminalData: vi.fn((_id, listener: () => void) => {
      notifyData = listener
      return releaseOutput
    }),
    subscribeToTerminalResize: vi.fn(() => vi.fn()),
    subscribeToPtyExit: vi.fn(() => vi.fn())
  }
  registerTerminalMirrorHandlers(runtime as unknown as OrcaRuntimeService)
  const open = mocks.handlers.get('terminalMirror:open')!
  const start = mocks.handlers.get('terminalMirror:start')!
  const painted = mocks.listeners.get('terminalMirror:painted')!
  async function openMirror() {
    mocks.read.mockResolvedValueOnce({
      attachmentId: 'attachment-a',
      screen: { data: 'preflight only', cols: 80, rows: 24 },
      reportCursorPosition: mocks.report
    })
    expect(await open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
    return currentWindow()
  }

  function currentWindow() {
    return mocks.windows.at(-1) as EventEmitter & {
      focus: ReturnType<typeof vi.fn>
      isDestroyed(): boolean
      options: { webPreferences: Record<string, unknown> }
      webContents: EventEmitter & { mainFrame: { url: string; send: ReturnType<typeof vi.fn> } }
    }
  }
  return {
    runtime,
    releaseRaw,
    releaseOutput,
    abort,
    open,
    start,
    painted,
    openMirror,
    currentWindow,
    data: () => notifyData()
  }
}

it('grants only the registered workbench and the exact mirror frame access to its one live source', async () => {
  const f = fixture()
  expect(await f.open({}, paneKey, 'pty-a')).toBe(false)
  expect(await f.open(mocks.trusted, paneKey, 'wrong-source')).toBe(false)
  const window = await f.openMirror()
  expect(window.options.webPreferences).toMatchObject({
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    preload: expect.stringContaining('terminal-mirror-preload.js')
  })
  const { webContents } = window
  const event = { sender: webContents, senderFrame: webContents.mainFrame }
  expect(f.start({ ...event, senderFrame: { ...event.senderFrame } })).toBe(false)
  expect(f.start(event)).toBe(true)
  const passiveMirror = f.runtime.registerPassiveTerminalMirror.mock.calls[0]?.[1]
  expect(passiveMirror?.isCurrent()).toBe(false)
  const screen = { cols: 80, rows: 24, data: 'current live frame' }
  mocks.read.mockResolvedValue({ attachmentId: 'attachment-a', screen })
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read.mock.calls).toEqual([
    ['pty-a', 'inc-a'],
    ['pty-a', 'inc-a', 'attachment-a']
  ])
  expect(webContents.mainFrame.send).toHaveBeenCalledWith('terminalMirror:update', {
    type: 'screen',
    id: 1,
    screen
  })
  expect(passiveMirror?.isCurrent()).toBe(true)
  passiveMirror?.reportCursorPosition(3, 4)
  expect(mocks.report).toHaveBeenCalledExactlyOnceWith(3, 4)
  f.data()
  f.painted({ ...event, sender: {} }, 1)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read).toHaveBeenCalledTimes(2)
  // A replacement workbench refreshes its own trust identity; B still uses its original feed.
  mocks.trusted = {}
  f.painted(event, 1)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'attachment-a')
  expect([...mocks.handlers.keys()].sort()).toEqual(['terminalMirror:open', 'terminalMirror:start'])
  expect([...mocks.listeners.keys()]).toEqual(['terminalMirror:painted'])
  webContents.emit('render-process-gone')
  expect(passiveMirror?.isCurrent()).toBe(false)
  expect(f.releaseRaw).toHaveBeenCalledTimes(1)
  expect(f.releaseOutput).toHaveBeenCalledTimes(1)
  expect(f.start(event)).toBe(false)
  window.emit('closed')
  expect(f.releaseRaw).toHaveBeenCalledTimes(1)
})

it('does not open a mirror for an older or unbound source', async () => {
  const f = fixture()
  mocks.read.mockResolvedValue(null)
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(false)
  expect(mocks.windows).toHaveLength(0)
  expect(mocks.read).toHaveBeenCalledOnce()
})

it('discards an opener whose document retired while the bound read was pending', async () => {
  const f = fixture()
  const trusted = mocks.trusted as { sender: EventEmitter }
  mocks.read.mockImplementationOnce(async () => {
    trusted.sender.emit('did-navigate')
    return { attachmentId: 'attachment-a' }
  })
  expect(await f.open(trusted, paneKey, 'pty-a')).toBe(false)
  expect(mocks.windows).toHaveLength(0)
})

it('refuses an attachment replaced before first paint, even for the same process', async () => {
  const f = fixture()
  const { webContents } = await f.openMirror()
  mocks.read.mockResolvedValue({
    attachmentId: 'attachment-b',
    screen: { data: 'unexpected successor', cols: 80, rows: 24 }
  })
  expect(f.start({ sender: webContents, senderFrame: webContents.mainFrame })).toBe(true)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith('terminalMirror:update', {
    type: 'unavailable'
  })
  expect(f.releaseRaw).toHaveBeenCalledOnce()
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'attachment-a')
  expect(mocks.read).toHaveBeenCalledTimes(2)
})

async function mountUnavailableMirror(f: ReturnType<typeof fixture>) {
  const old = await f.openMirror()
  const event = { sender: old.webContents, senderFrame: old.webContents.mainFrame }
  const first = { data: 'old live frame', cols: 80, rows: 24 }
  mocks.read.mockResolvedValueOnce({ attachmentId: 'attachment-a', screen: first })
  expect(f.start(event)).toBe(true)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(old.webContents.mainFrame.send).toHaveBeenCalledWith('terminalMirror:update', {
    type: 'screen',
    id: 1,
    screen: first
  })
  f.painted(event, 1)

  // Same physical PTY, different attachment. The old grant cannot read the successor.
  mocks.read.mockResolvedValueOnce(null)
  f.data()
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(old.webContents.mainFrame.send).toHaveBeenLastCalledWith('terminalMirror:update', {
    type: 'unavailable'
  })
  expect(f.releaseRaw).toHaveBeenCalledOnce()
  expect(old.isDestroyed()).toBe(false)
  return { old, event }
}

it('acquires a new grant before replacing an unavailable mirror of the same terminal', async () => {
  const f = fixture()
  const { old, event } = await mountUnavailableMirror(f)
  const screen = { data: 'successor live frame', cols: 90, rows: 25 }
  const grant = Promise.withResolvers<{ attachmentId: string; screen: typeof screen }>()
  mocks.read.mockReturnValueOnce(grant.promise)

  const reopening = f.open(mocks.trusted, paneKey, 'pty-a')
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a')
  expect(old.isDestroyed()).toBe(false)
  expect(old.focus).not.toHaveBeenCalled()
  expect(mocks.windows).toHaveLength(1)
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(false)
  expect(mocks.read).toHaveBeenCalledTimes(4)

  grant.resolve({ attachmentId: 'attachment-b', screen })
  expect(await reopening).toBe(true)
  expect(old.isDestroyed()).toBe(true)
  expect(mocks.windows).toHaveLength(2)
  const fresh = f.currentWindow()
  expect(f.start(event)).toBe(false)
  f.painted(event, 1)

  mocks.read.mockResolvedValueOnce({ attachmentId: 'attachment-b', screen })
  expect(f.start({ sender: fresh.webContents, senderFrame: fresh.webContents.mainFrame })).toBe(
    true
  )
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'attachment-b')
  expect(fresh.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith(
    'terminalMirror:update',
    { type: 'screen', id: 2, screen }
  )
  expect(old.webContents.mainFrame.send).toHaveBeenCalledTimes(2)
  expect(f.releaseRaw).toHaveBeenCalledOnce()
})

it('keeps the unavailable view when a fresh grant is denied', async () => {
  const f = fixture()
  const { old } = await mountUnavailableMirror(f)
  expect(await f.open({}, paneKey, 'pty-a')).toBe(false)
  f.runtime.captureLocalTerminalMirrorSource.mockReturnValueOnce({
    ptyId: 'pty-a',
    incarnationId: 'inc-b',
    signal: new AbortController().signal,
    isCurrent: () => true
  })
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(false)
  expect(mocks.read).toHaveBeenCalledTimes(3)

  mocks.read.mockResolvedValueOnce(null)
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(false)
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a')
  expect(mocks.windows).toHaveLength(1)
  expect(old.isDestroyed()).toBe(false)
  expect(old.focus).not.toHaveBeenCalled()
  expect(f.releaseRaw).toHaveBeenCalledOnce()
})

it('retires a view that never starts and requires an exact fresh grant on repeat Open', async () => {
  const f = fixture()
  const old = await f.openMirror()
  const oldEvent = { sender: old.webContents, senderFrame: old.webContents.mainFrame }

  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_START_TIMEOUT_MS - 1)
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
  expect(old.focus).toHaveBeenCalledOnce()
  expect(mocks.read).toHaveBeenCalledOnce()
  expect(old.isDestroyed()).toBe(false)
  await vi.advanceTimersByTimeAsync(1)

  expect(old.isDestroyed()).toBe(true)
  expect(f.start(oldEvent)).toBe(false)
  expect(f.runtime.registerPassiveTerminalMirror).not.toHaveBeenCalled()
  expect(f.runtime.subscribeToTerminalData).not.toHaveBeenCalled()
  expect(mocks.read).toHaveBeenCalledOnce()

  mocks.read.mockResolvedValueOnce(null)
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(false)
  expect(mocks.windows).toHaveLength(1)

  const screen = { data: 'freshly attached terminal frame', cols: 80, rows: 24 }
  mocks.read.mockResolvedValueOnce({ attachmentId: 'attachment-b', screen })
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
  const fresh = f.currentWindow()
  expect(fresh).not.toBe(old)
  expect(f.start(oldEvent)).toBe(false)
  expect(f.start({ sender: fresh.webContents, senderFrame: fresh.webContents.mainFrame })).toBe(
    true
  )
  mocks.read.mockResolvedValueOnce({ attachmentId: 'attachment-b', screen })
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'attachment-b')
  expect(fresh.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith(
    'terminalMirror:update',
    { type: 'screen', id: 1, screen }
  )
  expect(old.webContents.mainFrame.send).not.toHaveBeenCalled()
})

it('frees the pending window when its source retires before Start', async () => {
  const f = fixture()
  const old = await f.openMirror()
  const oldEvent = { sender: old.webContents, senderFrame: old.webContents.mainFrame }
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
  expect(old.focus).toHaveBeenCalledOnce()
  expect(mocks.read).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(1)

  f.abort.abort()
  expect(f.runtime.registerPassiveTerminalMirror).not.toHaveBeenCalled()
  expect(f.runtime.subscribeToTerminalData).not.toHaveBeenCalled()

  const screen = { data: 'the second terminal', cols: 80, rows: 24 }
  const replacement = { attachmentId: 'attachment-b', screen }
  const signal = new AbortController().signal
  f.runtime.captureLocalTerminalMirrorSource.mockImplementationOnce((key, id) =>
    key === secondPaneKey && id === 'pty-b'
      ? { ptyId: 'pty-b', incarnationId: 'inc-b', signal, isCurrent: () => !signal.aborted }
      : null
  )
  mocks.read.mockResolvedValueOnce(replacement)
  expect(await f.open(mocks.trusted, secondPaneKey, 'pty-b')).toBe(true)

  const fresh = f.currentWindow()
  expect(old.isDestroyed()).toBe(true)
  expect(fresh).not.toBe(old)
  expect(vi.getTimerCount()).toBe(1)
  expect(f.start(oldEvent)).toBe(false)
  old.emit('closed')
  expect(vi.getTimerCount()).toBe(1)
  expect(fresh.isDestroyed()).toBe(false)

  const event = { sender: fresh.webContents, senderFrame: fresh.webContents.mainFrame }
  mocks.read.mockResolvedValueOnce(replacement)
  expect(f.start(event)).toBe(true)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read.mock.calls).toEqual([
    ['pty-a', 'inc-a'],
    ['pty-b', 'inc-b'],
    ['pty-b', 'inc-b', 'attachment-b']
  ])
  expect(fresh.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith(
    'terminalMirror:update',
    { type: 'screen', id: 1, screen }
  )
  expect(old.webContents.mainFrame.send).not.toHaveBeenCalled()
  f.painted(event, 1)
  expect(vi.getTimerCount()).toBe(0)
})

it('retires the pending window on Start if source ownership has silently changed', async () => {
  const f = fixture()
  const isCurrent = vi.fn(() => true)
  f.runtime.captureLocalTerminalMirrorSource.mockReturnValueOnce({
    ptyId: 'pty-a',
    incarnationId: 'inc-a',
    signal: f.abort.signal,
    isCurrent
  })
  const old = await f.openMirror()
  const event = { sender: old.webContents, senderFrame: old.webContents.mainFrame }

  isCurrent.mockReturnValue(false)
  expect(f.start({ ...event, senderFrame: { ...event.senderFrame } })).toBe(false)
  expect(old.isDestroyed()).toBe(false)
  expect(vi.getTimerCount()).toBe(1)

  expect(f.start(event)).toBe(false)
  expect(old.isDestroyed()).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  expect(f.runtime.registerPassiveTerminalMirror).not.toHaveBeenCalled()
  expect(f.runtime.subscribeToTerminalData).not.toHaveBeenCalled()
  expect(mocks.read).toHaveBeenCalledOnce()
})

it('clears the startup deadline only on the exact view start or close', async () => {
  const f = fixture()
  const closed = await f.openMirror()
  expect(vi.getTimerCount()).toBe(1)
  closed.webContents.emit('render-process-gone')
  expect(closed.isDestroyed()).toBe(true)
  expect(vi.getTimerCount()).toBe(0)

  const healthy = await f.openMirror()
  const event = { sender: healthy.webContents, senderFrame: healthy.webContents.mainFrame }
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_START_TIMEOUT_MS - 1)
  expect(f.start({ sender: healthy.webContents, senderFrame: { ...event.senderFrame } })).toBe(
    false
  )
  expect(vi.getTimerCount()).toBe(1)
  expect(f.start(event)).toBe(true)

  const screen = { data: 'healthy screen', cols: 80, rows: 24 }
  mocks.read.mockResolvedValueOnce({ attachmentId: 'attachment-a', screen })
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(healthy.isDestroyed()).toBe(false)
  expect(healthy.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith(
    'terminalMirror:update',
    { type: 'screen', id: 1, screen }
  )
  f.painted(event, 1)
  expect(vi.getTimerCount()).toBe(0)
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
  expect(healthy.focus).toHaveBeenCalledOnce()
})

it('retires an unacknowledged read-only screen and reopens only with a fresh grant', async () => {
  const f = fixture()
  const old = await f.openMirror()
  const event = { sender: old.webContents, senderFrame: old.webContents.mainFrame }
  const screen = { data: 'last frame of stalled view', cols: 80, rows: 24 }
  mocks.read.mockResolvedValueOnce({ attachmentId: 'attachment-a', screen })
  expect(f.start(event)).toBe(true)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(old.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith('terminalMirror:update', {
    type: 'screen',
    id: 1,
    screen
  })

  f.data()
  f.painted(event, 0)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_PAINT_TIMEOUT_MS - 1)
  expect(old.webContents.mainFrame.send).toHaveBeenCalledOnce()
  expect(f.releaseRaw).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(old.webContents.mainFrame.send).toHaveBeenLastCalledWith('terminalMirror:update', {
    type: 'unavailable'
  })
  expect(f.releaseRaw).toHaveBeenCalledOnce()
  expect(f.releaseOutput).toHaveBeenCalledOnce()
  expect(old.isDestroyed()).toBe(false)
  f.painted(event, 1)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read).toHaveBeenCalledTimes(2)

  const freshScreen = { ...screen, data: 'fresh grant frame' }
  mocks.read.mockResolvedValueOnce({ attachmentId: 'validated-after-stall', screen: freshScreen })
  expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
  expect(old.isDestroyed()).toBe(true)
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a')
  const fresh = f.currentWindow()
  expect(fresh).not.toBe(old)
  mocks.read.mockResolvedValueOnce({ attachmentId: 'validated-after-stall', screen: freshScreen })
  expect(f.start({ sender: fresh.webContents, senderFrame: fresh.webContents.mainFrame })).toBe(
    true
  )
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'validated-after-stall')
  expect(fresh.webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith(
    'terminalMirror:update',
    { type: 'screen', id: 2, screen: freshScreen }
  )
})

it.each([false, true])(
  'retires only the crashed mirror, before first renderer start or afterward (started=%s)',
  async (started) => {
    const f = fixture()
    const crashed = await f.openMirror()
    const oldEvent = { sender: crashed.webContents, senderFrame: crashed.webContents.mainFrame }
    if (started) {
      expect(f.start(oldEvent)).toBe(true)
    }

    // Healthy repeat Open still focuses the same mirror and does not recapture the grant.
    expect(await f.open(mocks.trusted, paneKey, 'pty-a')).toBe(true)
    expect(crashed.focus).toHaveBeenCalledOnce()
    expect(mocks.read).toHaveBeenCalledOnce()
    crashed.webContents.emit('render-process-gone')
    expect(mocks.windows).toHaveLength(1)
    expect(await f.open({}, paneKey, 'pty-a')).toBe(false)
    expect(await f.open(mocks.trusted, paneKey, 'wrong-source')).toBe(false)

    const fresh = await f.openMirror()
    expect(fresh).not.toBe(crashed)
    expect(crashed.isDestroyed()).toBe(true)
    expect(mocks.read.mock.calls).toEqual([
      ['pty-a', 'inc-a'],
      ['pty-a', 'inc-a']
    ])
    expect(f.start(oldEvent)).toBe(false)
    expect(f.start({ sender: fresh.webContents, senderFrame: fresh.webContents.mainFrame })).toBe(
      true
    )
    f.painted(oldEvent, 1)
    crashed.webContents.emit('render-process-gone')
    crashed.emit('closed')
    expect(fresh.isDestroyed()).toBe(false)
    expect(f.releaseRaw).toHaveBeenCalledTimes(started ? 1 : 0)
    expect(f.releaseOutput).toHaveBeenCalledTimes(started ? 1 : 0)

    mocks.read.mockResolvedValue({
      attachmentId: 'attachment-a',
      screen: { data: 'fresh paint', cols: 80, rows: 24 }
    })
    await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'attachment-a')
    expect(fresh.webContents.mainFrame.send).toHaveBeenCalledOnce()
    expect(crashed.webContents.mainFrame.send).not.toHaveBeenCalled()

    // Ordinary loss still shows Unavailable on the fresh window, rather than closing it.
    f.abort.abort()
    expect(fresh.webContents.mainFrame.send).toHaveBeenLastCalledWith('terminalMirror:update', {
      type: 'unavailable'
    })
    expect(fresh.isDestroyed()).toBe(false)
  }
)
