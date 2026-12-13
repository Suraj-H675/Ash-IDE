import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalCompanionFrame } from '../../shared/terminal/replay/terminal-keyboard-companion'
import { TERMINAL_INPUT_CHUNK_MAX_BYTES } from '../../shared/terminal/input/terminal-input'
import {
  WRITE_ACCEPTED,
  type WriteSettlement
} from '../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { TerminalPreviewConnectResult } from '../../shared/terminal/replay/terminal-preview'
import type { DesktopInputEndpoint, IPtyProvider } from '../providers/pty-provider-contract'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { ptySizes } from './pty/delivery/visibility-state'
import { installPtyResizeVisibilityIpc } from './pty/ipc/resize-visibility'
import { installPtyWriteIpcHandlers } from './pty/ipc/write'
import { setPtyHostBindings, type PtyIpcSurface } from './pty/pty-host-bindings'
import { ptyIncarnationById, ptyOwnership } from './pty/provider/ownership-state'
import { createPtyIpcSession, type PtyRendererDelivery } from './pty/session'
import { registerTerminalPreviewHandlers } from './terminal-preview'
import { startCompanionDocument } from './terminal-keyboard-companion-document'
import { registerTerminalKeyboardCompanionHandlers } from './terminal-keyboard-companion'
import { registerTerminalMirrorHandlers } from './terminal-mirror'
import { TERMINAL_MIRROR_SAMPLE_INTERVAL_MS } from './terminal-mirror-feed'
import {
  companionTestPtyId as id,
  companionTestScreen as screen,
  companionTestTiledScreen as tiled,
  companionTestUrl as url,
  contentsFor,
  held,
  noopUnsubscribe,
  openCompanion,
  primaryResize,
  sentControls,
  sentFrames,
  showCompanionWithResize,
  type FakeCompanionWindow
} from './terminal-keyboard-companion-test-support'
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: never[]) => unknown>(),
  events: new Map<string, (...args: never[]) => void>(),
  provider: undefined as IPtyProvider | undefined,
  trusted: undefined as IpcMainInvokeEvent | undefined,
  windows: [] as FakeCompanionWindow[]
}))
vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: {
    on: (name: string, fn: (...args: never[]) => void) => mocks.events.set(name, fn),
    handle: (name: string, fn: (...args: never[]) => unknown) => mocks.handlers.set(name, fn),
    removeHandler: (name: string) => mocks.handlers.delete(name)
  },
  BrowserWindow: class extends EventEmitter {
    renderer = contentsFor(20 + mocks.windows.length)
    #destroyed = false
    webContents = Object.assign(this.renderer.sender, {
      isDestroyed: () => this.#destroyed,
      setWindowOpenHandler: vi.fn(),
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }
    })
    constructor() {
      super()
      mocks.windows.push(this)
    }
    async loadFile(path: string) {
      this.renderer.frame.url = pathToFileURL(path).href
      this.webContents.emit('did-navigate')
    }
    destroy = vi.fn(() => {
      this.#destroyed = true
      this.webContents.emit('destroyed')
      this.emit('closed')
    })
    isDestroyed() {
      return this.#destroyed
    }
    showInactive() {
      this.emit('shown-inactive')
    }
    removeMenu() {}
  }
}))
vi.mock('./pty/provider/registry', () => ({
  tryGetProviderForPty: () => mocks.provider,
  getLocalPtyProvider: () => mocks.provider,
  resolvePtyExecutionHost: () => 'local'
}))
vi.mock('./pty/ipc/terminal-view-attributes-ipc', () => ({
  installTerminalViewAttributesIpc: vi.fn()
}))
vi.mock('../window/dashboard-popout-window', () => ({
  isDashboardPopoutRenderer: (source: WebContents) => source.id === 2
}))
vi.mock('./ui', () => ({
  isTrustedUIRenderer: () => false,
  isRegisteredWorkbenchMainFrameEvent: (event: unknown) => event === mocks.trusted
}))

afterEach(() => {
  ptySizes.delete(id)
  ptyOwnership.clear()
  ptyIncarnationById.clear()
  mocks.handlers.clear()
  mocks.events.clear()
  mocks.provider = undefined
  mocks.trusted = undefined
  mocks.windows.length = 0
  setPtyHostBindings({})
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function setupDesktopInput() {
  const primary = contentsFor(1)
  const dashboard = contentsFor(2)
  const emitted: string[] = []
  const outputListeners = new Set<() => void>()
  const ptyEvents = new Map<string, Parameters<PtyIpcSurface['on']>[1]>()
  let driver: 'desktop' | 'mobile' = 'desktop'
  const settle = vi.fn<(data: string) => WriteSettlement | Promise<WriteSettlement>>((data) => {
    emitted.push(data)
    return WRITE_ACCEPTED
  })
  const write = vi.fn(async (_frame: TerminalCompanionFrame, key: string) => {
    emitted.push(key)
    return true
  })
  ptyOwnership.set(id, 'local')
  ptyIncarnationById.set(id, 'same-physical-owner')
  mocks.provider = {
    captureDesktopInputEpoch: () => ({ isCurrent: () => true, write: () => false, settle })
  } as unknown as IPtyProvider
  const runtime = {
    getDriver: () => ({ kind: driver }),
    getTerminalSize: () => ({ cols: 80, rows: 24 }),
    getPtyOutputSequence: () => 0,
    serializeTerminalBuffer: async () => ({ data: '', cols: 80, rows: 24, seq: 0 }),
    noteRemoteDesktopHostInput: () => undefined,
    registerRawTerminalViewSubscriber: noopUnsubscribe,
    registerPassiveTerminalMirror: noopUnsubscribe,
    subscribeToTerminalData: (_target: string, listener: () => void) => {
      outputListeners.add(listener)
      return () => outputListeners.delete(listener)
    },
    subscribeToTerminalResize: noopUnsubscribe,
    subscribeToPtyExit: noopUnsubscribe,
    writeTerminalPreviewInput: async (
      _target: string,
      data: string,
      endpoint?: DesktopInputEndpoint
    ) => !endpoint?.legacy && (await endpoint?.settle(data))?.outcome === 'accepted'
  } as unknown as OrcaRuntimeService
  const mainWindow = {
    isDestroyed: () => false,
    isFocused: () => true,
    isMinimized: () => false,
    isVisible: () => true,
    webContents: primary.sender
  } as PtyRendererDelivery
  setPtyHostBindings({
    ipc: {
      handle: (name, fn) => {
        mocks.handlers.set(name, fn)
      },
      on: (name, fn) => {
        ptyEvents.set(name, fn)
      },
      removeHandler: (name) => {
        mocks.handlers.delete(name)
      },
      removeAllListeners: (name) => {
        ptyEvents.delete(name)
      }
    } satisfies PtyIpcSurface
  })
  const invoke = (name: string, event: IpcMainInvokeEvent, ...args: unknown[]): unknown =>
    (mocks.handlers.get(name) as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown)(
      event,
      ...args
    )
  installPtyWriteIpcHandlers({ mainWindow, runtime })
  registerTerminalPreviewHandlers(runtime)
  const workbenchKey = (data: string) =>
    invoke('pty:writeAccepted', primary.invokeEvent, { id, data, inputKind: 'driving' })
  return {
    primary,
    dashboard,
    runtime,
    emitted,
    settle,
    write,
    workbenchKey,
    invoke,
    ptyEvents,
    output: () => {
      for (const notify of outputListeners) {
        notify()
      }
    },
    setMobile: (mobile: boolean) => {
      driver = mobile ? 'mobile' : 'desktop'
    }
  }
}

it('keeps one actual Main input lane across explicit take, primary close, and a pending key at release', async () => {
  const { primary, dashboard, runtime, emitted, settle, write, invoke } = setupDesktopInput()
  const companion = contentsFor(3)
  const preview = (await invoke('terminalPreview:connect', dashboard.invokeEvent, {
    ptyId: id
  })) as TerminalPreviewConnectResult
  const previewArgs = { ptyId: id, generation: preview.localPaint!.generation }
  expect(invoke('terminalPreview:painted', dashboard.invokeEvent, previewArgs)).toBe(true)
  const dashboardKey = (data: string) =>
    invoke('terminalPreview:input', dashboard.invokeEvent, { ...previewArgs, data })
  const lifecycle = new AbortController()
  const doc = startCompanionDocument(
    runtime,
    companion.sender,
    companion.frame as unknown as WebFrameMain,
    url,
    { ptyId: id, signal: lifecycle.signal },
    () => true,
    {
      firstFrame: screen,
      isCurrent: () => true,
      read: async () => screen,
      write,
      reportCursorPosition: vi.fn(),
      onEndpointLost: noopUnsubscribe
    },
    vi.fn()
  )!
  const paste = held<WriteSettlement>()
  const last = held<boolean>()
  try {
    expect(await doc.take()).toBe(false)
    expect(await doc.key('b', companion.invokeEvent)).toBe(false)
    expect(await dashboardKey('viewing does not acquire')).toBe(true)
    const update = companion.send.mock.calls[0][1]
    expect(update.type).toBe('frame')
    doc.painted(update.type === 'frame' ? update.id : 0)
    const prefix = 'p'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES)
    settle.mockImplementationOnce((data) => {
      emitted.push(data)
      return paste.capture()
    })
    const sending = invoke('pty:writeAccepted', primary.invokeEvent, {
      id,
      data: `${prefix}TAIL`,
      inputKind: 'driving'
    })
    await paste.began
    expect(await doc.take()).toBe(false)
    paste.settle(WRITE_ACCEPTED)
    expect(await sending).toBe(true)
    const competing = await Promise.all([doc.take(), doc.take()])
    expect(competing.filter(Boolean)).toHaveLength(1)
    expect(await dashboardKey('blocked')).toBe(false)
    expect(
      await invoke('pty:writeAccepted', primary.invokeEvent, {
        id,
        data: 'blocked',
        inputKind: 'driving'
      })
    ).toBe(false)

    primary.sender.emit('destroyed')
    expect(await doc.key('K', companion.invokeEvent)).toBe(true)
    write.mockImplementationOnce((_frame, data) => {
      emitted.push(data)
      return last.capture()
    })
    const pending = doc.key('J', companion.invokeEvent)
    await last.began
    doc.release()
    expect(companion.send.mock.lastCall?.[1]).toEqual({ type: 'control', state: 'releasing' })
    expect(await dashboardKey('too soon')).toBe(false)
    expect(await doc.take()).toBe(false)
    expect(await doc.key('x', companion.invokeEvent)).toBe(false)
    last.settle(true)
    expect(await pending).toBe(true)
    expect(companion.send.mock.lastCall?.[1]).toEqual({ type: 'control', state: 'viewing' })
    expect(await dashboardKey('after settlement')).toBe(true)
    expect(emitted).toEqual([
      'viewing does not acquire',
      prefix,
      'TAIL',
      'K',
      'J',
      'after settlement'
    ])
    expect(await doc.take()).toBe(true)
    companion.sender.emit('did-navigate')
    expect(await doc.key('t', companion.invokeEvent)).toBe(false)
    expect(await dashboardKey('after retirement')).toBe(true)

    const next = contentsFor(4)
    const read = vi.fn(async (): Promise<TerminalCompanionFrame | null> => screen)
    const stillOpen = startCompanionDocument(
      runtime,
      next.sender,
      next.frame as unknown as WebFrameMain,
      url,
      { ptyId: id, signal: lifecycle.signal },
      () => true,
      {
        firstFrame: screen,
        isCurrent: () => true,
        read,
        write,
        reportCursorPosition: vi.fn(),
        onEndpointLost: noopUnsubscribe
      },
      vi.fn()
    )!
    try {
      const first = next.send.mock.calls[0][1]
      stillOpen.painted(first.type === 'frame' ? first.id : 0)
      expect(await stillOpen.take()).toBe(true)
      // Main still knows the same process/pair; a rotated attachment has no output to wake B.
      read.mockResolvedValue(null)
      vi.useFakeTimers()
      expect(await dashboardKey('never replay this contention')).toBe(false)
      await vi.runAllTimersAsync()
      expect(next.send.mock.lastCall?.[1]).toEqual({ type: 'control', state: 'unavailable' })
      expect(await dashboardKey('after exact grant retired')).toBe(true)
      expect(emitted).not.toContain('never replay this contention')
    } finally {
      stillOpen.dispose()
    }
  } finally {
    paste.settle(WRITE_ACCEPTED)
    last.settle(false)
    doc.dispose()
    dashboard.sender.emit('destroyed')
  }
})

it('expires authority for one unpainted refresh, without dropping the painted frame or overtaking a held key', async () => {
  vi.useFakeTimers()
  const fixture = setupDesktopInput()
  const { doc, companion, read } = openCompanion(fixture, 3)
  const pending = held<boolean>()
  try {
    expect(await doc.take()).toBe(true)
    const samplesAtRest = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(3_000)
    expect(read).toHaveBeenCalledTimes(samplesAtRest)
    expect(sentControls(companion)).toEqual(['controlling'])

    fixture.write.mockImplementationOnce((_frame, key) => {
      fixture.emitted.push(key)
      return pending.capture()
    })
    const sending = doc.key('p', companion.invokeEvent)
    await pending.began
    fixture.output()
    await vi.advanceTimersByTimeAsync(75)
    const overdue = sentFrames(companion)[1]
    expect(overdue).toBeDefined()
    doc.painted(sentFrames(companion)[0].id)
    expect(await doc.key('x', companion.invokeEvent)).toBe(false)
    fixture.output()
    await vi.advanceTimersByTimeAsync(3_000)

    expect(sentControls(companion)).toEqual(['controlling', 'releasing'])
    expect(sentFrames(companion)).toHaveLength(2)
    expect(await fixture.workbenchKey('before receipt')).toBe(false)
    pending.settle(true)
    expect(await sending).toBe(true)
    expect(sentControls(companion)).toEqual(['controlling', 'releasing', 'viewing'])
    expect(await fixture.workbenchKey('after receipt')).toBe(true)

    doc.painted(overdue.id)
    expect(await doc.key('x', companion.invokeEvent)).toBe(false)
    await vi.advanceTimersByTimeAsync(75)
    doc.painted(sentFrames(companion)[2].id)
    expect(sentControls(companion)).toEqual(['controlling', 'releasing', 'viewing'])
    expect(await fixture.workbenchKey('after late paint')).toBe(true)
    expect(await doc.take()).toBe(true)
    fixture.output()
    await vi.advanceTimersByTimeAsync(75)
    doc.painted(sentFrames(companion)[3].id)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await doc.key('r', companion.invokeEvent)).toBe(true)
    expect(fixture.emitted).toEqual(['p', 'after receipt', 'after late paint', 'r'])
  } finally {
    pending.settle(false)
    doc.dispose()
  }
})

it('notifies the retired controller once, then permits a deliberate take without reviving old authority', async () => {
  const fixture = setupDesktopInput()
  const { doc, companion } = openCompanion(fixture, 3)
  const replacement = openCompanion(fixture, 4)
  const pending = held<boolean>()
  try {
    expect(await doc.take()).toBe(true)
    fixture.write.mockImplementationOnce((_frame, data) => {
      fixture.emitted.push(data)
      return pending.capture()
    })
    const sending = doc.key('h', companion.invokeEvent)
    await pending.began
    fixture.setMobile(true)
    expect(await fixture.workbenchKey('wrong floor')).toBe(false)
    expect(sentControls(companion)).toEqual(['controlling', 'releasing'])

    fixture.setMobile(false)
    expect(await replacement.doc.take()).toBe(false)
    expect(await doc.take()).toBe(false)
    expect(await doc.key('stale', companion.invokeEvent)).toBe(false)
    doc.release()
    pending.settle(true)
    expect(await sending).toBe(true)
    expect(sentControls(companion)).toEqual(['controlling', 'releasing', 'viewing'])

    const contender = await Promise.all([doc.take(), doc.take()])
    expect(contender.filter(Boolean)).toHaveLength(1)
    fixture.setMobile(true)
    expect(await fixture.workbenchKey('mobile floor remains authoritative')).toBe(false)
    expect(sentControls(companion)).toEqual([
      'controlling',
      'releasing',
      'viewing',
      'controlling',
      'releasing',
      'viewing'
    ])
    fixture.setMobile(false)
    expect(await fixture.workbenchKey('workbench reclaims')).toBe(true)
    expect(await replacement.doc.take()).toBe(true)
    doc.release()
    expect(await doc.key('z', companion.invokeEvent)).toBe(false)
    expect(await fixture.workbenchKey('replacement remains controller')).toBe(false)
    expect(await replacement.doc.key('n', replacement.companion.invokeEvent)).toBe(true)
    expect(sentControls(replacement.companion)).toEqual(['controlling'])
    expect(fixture.emitted).toEqual(['h', 'workbench reclaims', 'n'])
  } finally {
    pending.settle(false)
    doc.dispose()
    replacement.doc.dispose()
  }
})

it('stops control at the original endpoint loss; a replacement cannot acquire until a pending key finishes', async () => {
  const fixture = setupDesktopInput()
  const { doc, companion, loseEndpoint } = openCompanion(fixture, 3)
  const replacement = openCompanion(fixture, 4)
  const pending = held<boolean>()
  try {
    expect(await doc.take()).toBe(true)
    fixture.write.mockImplementationOnce(() => pending.capture())
    const sending = doc.key('j', companion.invokeEvent)
    await pending.began
    loseEndpoint()
    expect(sentControls(companion)).toEqual(['controlling', 'unavailable'])
    expect(await replacement.doc.take()).toBe(false)
    expect(await fixture.workbenchKey('during loss')).toBe(false)
    pending.settle(false)
    expect(await sending).toBe(false)
    loseEndpoint()
    expect(sentControls(companion)).toEqual(['controlling', 'unavailable'])
    expect(await doc.take()).toBe(false)
    expect(await replacement.doc.take()).toBe(true)
    expect(await replacement.doc.key('m', replacement.companion.invokeEvent)).toBe(true)
    expect(fixture.emitted).toEqual(['m'])
  } finally {
    pending.settle(false)
    doc.dispose()
    replacement.doc.dispose()
  }
})

function setupCompanionWindows() {
  const fixture = setupDesktopInput()
  const { primary, runtime, invoke, ptyEvents, write } = fixture
  mocks.trusted = primary.invokeEvent
  const pane = 'tab-a:4ac42075-c0ee-4bdc-9b2e-f50a99e98813'
  const lifetime = new AbortController()
  const captureSource = vi.fn((paneKey: string, expectedId: string) =>
    paneKey === pane && expectedId === id && !lifetime.signal.aborted
      ? {
          ptyId: id,
          incarnationId: 'same-physical-owner',
          signal: lifetime.signal,
          isCurrent: () => !lifetime.signal.aborted
        }
      : null
  )
  Object.assign(runtime, {
    captureLocalTerminalMirrorSource: captureSource,
    isResizeSuppressed: () => false,
    onExternalPtyResize: vi.fn()
  })
  const disposeEndpoint = vi.fn()
  const read = vi.fn<() => Promise<TerminalCompanionFrame | null>>(async () => screen)
  const resize = vi.fn()
  const capture = vi.fn(async () => ({
    firstFrame: screen,
    isCurrent: () => !lifetime.signal.aborted,
    read,
    write,
    reportCursorPosition: vi.fn(),
    onEndpointLost: () => disposeEndpoint
  }))
  const readMirror = vi.fn(async () => ({ attachmentId: 'same-pair-and-grant', screen }))
  Object.assign(mocks.provider!, {
    captureKeyboardCompanion: capture,
    getAttachedLiveScreen: readMirror,
    resize
  })
  registerTerminalKeyboardCompanionHandlers(runtime)
  registerTerminalMirrorHandlers(runtime)
  installPtyResizeVisibilityIpc(createPtyIpcSession({ runtime }))

  const resizePrimary = primaryResize(ptyEvents, primary.invokeEvent)

  const open = (event = primary.invokeEvent, expected = id) =>
    invoke('keyboardCompanion:open', event, pane, expected)
  const send = (window: FakeCompanionWindow, name: string, payload?: unknown) =>
    (mocks.events.get(name) as (source: IpcMainInvokeEvent, payload?: unknown) => void)(
      window.renderer.invokeEvent,
      payload
    )
  const start = (window: FakeCompanionWindow) =>
    invoke('keyboardCompanion:start', window.renderer.invokeEvent)
  const take = (window: FakeCompanionWindow) =>
    invoke('keyboardCompanion:takeControl', window.renderer.invokeEvent)
  const key = (window: FakeCompanionWindow, data: string) =>
    invoke('keyboardCompanion:key', window.renderer.invokeEvent, data)
  const paint = (window: FakeCompanionWindow) =>
    send(window, 'keyboardCompanion:painted', sentFrames(window.renderer).at(-1)?.id)
  return {
    ...fixture,
    lifetime,
    capture,
    read,
    resize,
    resizePrimary,
    resizeWhenShown(window: FakeCompanionWindow, frame: TerminalCompanionFrame) {
      showCompanionWithResize(window, frame, resizePrimary)
    },
    disposeEndpoint,
    open,
    openMirror: () => invoke('terminalMirror:open', primary.invokeEvent, pane, id),
    readMirror,
    send,
    start,
    take,
    key,
    paint
  }
}

it('settles the tiled grid on the original PTY before granting the first keyboard lease', async () => {
  vi.useFakeTimers()
  const f = setupCompanionWindows()
  expect(await f.open()).toBe(true)
  const companion = mocks.windows[0]
  expect(f.start(companion)).toBe(true)
  f.paint(companion)
  const oldTake = held<TerminalCompanionFrame>()
  f.read.mockImplementationOnce(oldTake.capture)
  const taking = f.take(companion)
  await oldTake.began
  try {
    f.resizeWhenShown(companion, tiled)
    expect(f.resize).toHaveBeenCalledExactlyOnceWith(id, tiled.cols, tiled.rows)
    oldTake.settle(screen)
    expect(await taking).toBe(false)
    // The resize IPC is fire-and-forget. An old daemon sample must not reopen the keyboard.
    f.read.mockResolvedValueOnce(screen).mockResolvedValue(tiled)
    await vi.advanceTimersByTimeAsync(75)
    expect(sentFrames(companion.renderer)).toHaveLength(1)
    expect(await f.take(companion)).toBe(false)
    await vi.runAllTimersAsync()
    expect(sentFrames(companion.renderer).at(-1)?.frame).toEqual(tiled)
    f.send(companion, 'keyboardCompanion:painted', 1)
    expect(await f.take(companion)).toBe(false)
    expect(await f.key(companion, 'x')).toBe(false)
    expect(f.emitted).toEqual([])
    f.paint(companion)
    expect(await f.take(companion)).toBe(true)
    expect(await f.workbenchKey('refused')).toBe(false)
    expect(await f.key(companion, 'c')).toBe(true)
    f.send(companion, 'keyboardCompanion:releaseControl')
    expect(await f.workbenchKey('main')).toBe(true)
    expect(f.capture.mock.calls).toEqual([[id, 'same-physical-owner']])
    expect(f.write).toHaveBeenCalledExactlyOnceWith(tiled, 'c')
    expect(f.emitted).toEqual(['c', 'main'])
    const retake = held<TerminalCompanionFrame>()
    f.read.mockImplementationOnce(retake.capture)
    const retaking = f.take(companion)
    await retake.began
    f.resizePrimary(60, 16)
    retake.settle(tiled) // Daemon still has the formerly locked grid, but the second Take must fail.
    expect(await retaking).toBe(false)
    expect(sentControls(companion.renderer).at(-1)).toBe('unavailable')
    expect(await f.take(companion)).toBe(false)
  } finally {
    oldTake.settle(screen)
    companion.destroy()
  }
})

it('fences an accepted resize while the initial daemon grant is still in flight', async () => {
  vi.useFakeTimers()
  const f = setupCompanionWindows()
  const capture = f.capture.getMockImplementation()!
  const gate = held<void>()
  f.capture.mockImplementationOnce(async () => {
    await gate.capture()
    return capture()
  })
  const opening = f.open()
  await gate.began
  f.resizePrimary(tiled.cols, tiled.rows)
  gate.settle(undefined)
  expect(await opening).toBe(true)
  const companion = mocks.windows[0]
  try {
    expect(f.start(companion)).toBe(true)
    expect(sentFrames(companion.renderer)).toEqual([])
    expect(await f.take(companion)).toBe(false)
    f.read.mockResolvedValue(tiled)
    await vi.runAllTimersAsync()
    f.paint(companion)
    expect(await f.take(companion)).toBe(true)
    expect(f.capture).toHaveBeenCalledOnce()
  } finally {
    companion.destroy()
  }
})

it.each(['before-start', 'before-first-paint'])(
  'recovers when tiling resizes the main PTY (%s)',
  async (phase) => {
    vi.useFakeTimers()
    const f = setupCompanionWindows()
    expect(await f.open()).toBe(true)
    const companion = mocks.windows[0]
    try {
      const started = phase === 'before-first-paint'
      if (started) {
        expect(f.start(companion)).toBe(true)
      }
      f.resizeWhenShown(companion, tiled)
      f.read.mockResolvedValue(tiled)
      if (started) {
        f.paint(companion)
      } else {
        expect(f.start(companion)).toBe(true)
      }
      await vi.runAllTimersAsync()
      expect(sentFrames(companion.renderer).at(-1)?.frame).toEqual(tiled)
      expect(sentControls(companion.renderer)).not.toContain('unavailable')
      expect(await f.take(companion)).toBe(false)
      f.paint(companion)
      expect(await f.take(companion)).toBe(true)
    } finally {
      companion.destroy()
    }
  }
)

it.each(['source-retired', 'attachment-rotated'])(
  'fails closed while waiting for the tiled grid (%s)',
  async (loss) => {
    vi.useFakeTimers()
    const f = setupCompanionWindows()
    expect(await f.open()).toBe(true)
    const companion = mocks.windows[0]
    const sample = held<TerminalCompanionFrame | null>()
    try {
      f.resizeWhenShown(companion, tiled)
      expect(f.start(companion)).toBe(true)
      f.read.mockImplementationOnce(sample.capture).mockResolvedValue(null)
      await vi.advanceTimersByTimeAsync(75)
      expect(f.read).toHaveBeenCalledTimes(1)
      if (loss === 'source-retired') {
        f.lifetime.abort()
      }
      sample.settle(loss === 'source-retired' ? tiled : null)
      await vi.runAllTimersAsync()
      expect(sentFrames(companion.renderer)).toEqual([])
      expect(sentControls(companion.renderer).at(-1)).toBe('unavailable')
      expect(await f.take(companion)).toBe(false)
      expect(await f.key(companion, 'x')).toBe(false)
      expect(f.capture).toHaveBeenCalledOnce()
      expect(f.emitted).toEqual([])
    } finally {
      sample.settle(null)
      companion.destroy()
    }
  }
)

it('retires a keyboard companion that crashes before its renderer starts', async () => {
  const f = setupCompanionWindows()
  expect(await f.open()).toBe(true)
  const crashed = mocks.windows[0]
  expect(await f.open()).toBe(false)
  crashed.renderer.sender.emit('render-process-gone')
  expect(mocks.windows).toHaveLength(1)
  expect(await f.open()).toBe(true)
  expect(crashed.destroy).toHaveBeenCalledOnce()
  expect(f.disposeEndpoint).not.toHaveBeenCalled()
  expect(f.start(crashed)).toBe(false)
  const fresh = mocks.windows[1]
  fresh.renderer.sender.emit('render-process-gone')
  f.lifetime.abort()
  expect(await f.open()).toBe(false)
  expect(f.capture.mock.calls).toEqual([
    [id, 'same-physical-owner'],
    [id, 'same-physical-owner']
  ])
})

it('reopens a crashed controller from a trusted workbench without replay or another view losing its feed', async () => {
  vi.useFakeTimers()
  const f = setupCompanionWindows()
  expect(await f.openMirror()).toBe(true)
  const mirror = mocks.windows[0]
  expect(f.invoke('terminalMirror:start', mirror.renderer.invokeEvent)).toBe(true)
  await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
  expect(f.readMirror).toHaveBeenLastCalledWith(id, 'same-physical-owner', 'same-pair-and-grant')
  expect(mirror.renderer.send).toHaveBeenCalledOnce()
  expect(await f.open()).toBe(true)
  const crashed = mocks.windows[1]
  expect(f.start(crashed)).toBe(true)
  f.paint(crashed)
  expect(await f.take(crashed)).toBe(true)
  const prior = held<boolean>()
  try {
    f.write.mockImplementationOnce((_painted, data) => {
      f.emitted.push(data)
      return prior.capture()
    })
    const sending = f.key(crashed, 'j')
    await prior.began
    crashed.renderer.sender.emit('render-process-gone')
    expect(f.disposeEndpoint).toHaveBeenCalledOnce()
    expect(mocks.windows).toHaveLength(2)
    expect(mirror.isDestroyed()).toBe(false)
    expect(await f.workbenchKey('blocked until receipt')).toBe(false)

    const current = contentsFor(4).invokeEvent
    mocks.trusted = current
    expect(await f.open(f.primary.invokeEvent)).toBe(false)
    expect(await f.open(current, 'other-pty')).toBe(false)
    expect(await f.open(current)).toBe(true)
    expect(crashed.destroy).toHaveBeenCalledOnce()
    expect(f.capture.mock.calls).toEqual([
      [id, 'same-physical-owner'],
      [id, 'same-physical-owner']
    ])
    const fresh = mocks.windows[2]
    expect(f.start(crashed)).toBe(false)
    expect(f.start(fresh)).toBe(true)
    f.paint(crashed)
    expect(await f.take(fresh)).toBe(false)
    f.paint(fresh)
    expect(await f.key(fresh, 'k')).toBe(false)
    expect(await f.take(fresh)).toBe(false)
    expect(await f.key(crashed, 'k')).toBe(false)

    prior.settle(false) // An uncertain receipt must not replay the already handed-off key.
    expect(await sending).toBe(false)
    expect(await f.workbenchKey('still viewing')).toBe(true)
    expect(await f.take(fresh)).toBe(true)
    f.send(crashed, 'keyboardCompanion:releaseControl')
    crashed.renderer.sender.emit('render-process-gone')
    crashed.emit('closed')
    expect(crashed.destroy).toHaveBeenCalledOnce()
    expect(f.disposeEndpoint).toHaveBeenCalledOnce()
    expect(fresh.isDestroyed()).toBe(false)
    expect(await f.key(fresh, 'n')).toBe(true)
    f.output()
    f.send(mirror, 'terminalMirror:painted', 1)
    await vi.advanceTimersByTimeAsync(TERMINAL_MIRROR_SAMPLE_INTERVAL_MS)
    expect(sentFrames(fresh.renderer)).toHaveLength(2)
    f.paint(fresh)
    expect(mirror.renderer.send).toHaveBeenCalledTimes(2)
    expect(f.readMirror).toHaveBeenLastCalledWith(id, 'same-physical-owner', 'same-pair-and-grant')
    mirror.renderer.sender.emit('render-process-gone')
    expect(mirror.destroy).toHaveBeenCalledOnce()
    expect(fresh.isDestroyed()).toBe(false)
    expect(await f.key(fresh, 'm')).toBe(true)
    expect(f.emitted).toEqual(['j', 'still viewing', 'n', 'm'])
    fresh.destroy()
  } finally {
    prior.settle(false)
  }
})
