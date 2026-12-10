import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { PassiveTerminalMirror } from '../runtime/terminal/view/runtime-terminal-view-subscribers'
import { registerTerminalMirrorHandlers } from './terminal-mirror'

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
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { detached: false, url: '', send: vi.fn() },
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => false,
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }
    })
    async loadFile(path: string) {
      this.webContents.mainFrame.url = pathToFileURL(path).href
      this.webContents.emit('did-navigate')
    }
    focus() {}
    removeMenu() {}
    isDestroyed() {
      return false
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
vi.mock('./pty/pane/key-state', () => ({
  isValidPaneKey: (key: unknown) => key === paneKey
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
    isCurrent: () => true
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
    return mocks.windows[0] as EventEmitter & {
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
  await vi.runAllTimersAsync()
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
  await vi.runAllTimersAsync()
  expect(mocks.read).toHaveBeenCalledTimes(2)
  // A replacement workbench refreshes its own trust identity; B still uses its original feed.
  mocks.trusted = {}
  f.painted(event, 1)
  await vi.runAllTimersAsync()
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
  await vi.runAllTimersAsync()
  expect(webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith('terminalMirror:update', {
    type: 'unavailable'
  })
  expect(f.releaseRaw).toHaveBeenCalledOnce()
  expect(mocks.read).toHaveBeenLastCalledWith('pty-a', 'inc-a', 'attachment-a')
  expect(mocks.read).toHaveBeenCalledTimes(2)
})
