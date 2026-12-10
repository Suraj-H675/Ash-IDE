import { EventEmitter } from 'node:events'
import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  TerminalCompanionEvent,
  TerminalCompanionFrame
} from '../../shared/terminal/replay/terminal-keyboard-companion'
import { TERMINAL_INPUT_CHUNK_MAX_BYTES } from '../../shared/terminal/input/terminal-input'
import {
  WRITE_ACCEPTED,
  type WriteSettlement
} from '../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { TerminalPreviewConnectResult } from '../../shared/terminal/replay/terminal-preview'
import type { DesktopInputEndpoint, IPtyProvider } from '../providers/pty-provider-contract'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { installPtyWriteIpcHandlers } from './pty/ipc/write'
import { setPtyHostBindings, type PtyIpcSurface } from './pty/pty-host-bindings'
import { ptyIncarnationById, ptyOwnership } from './pty/provider/ownership-state'
import type { PtyRendererDelivery } from './pty/session'
import { registerTerminalPreviewHandlers } from './terminal-preview'
import { startCompanionDocument } from './terminal-keyboard-companion-document'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: never[]) => unknown>(),
  events: new Map<string, (...args: never[]) => void>(),
  provider: undefined as IPtyProvider | undefined
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: never[]) => unknown) => mocks.handlers.set(name, fn),
    removeHandler: (name: string) => mocks.handlers.delete(name)
  }
}))
vi.mock('./pty/provider/registry', () => ({
  tryGetProviderForPty: () => mocks.provider,
  getLocalPtyProvider: () => mocks.provider,
  resolvePtyExecutionHost: () => 'local'
}))
vi.mock('../window/dashboard-popout-window', () => ({
  isDashboardPopoutRenderer: (source: WebContents) => source.id === 2
}))
vi.mock('./ui', () => ({ isTrustedUIRenderer: () => false }))

const id = 'synthetic-companion-pty'
const url = 'file:///synthetic-companion.html'
const screen: TerminalCompanionFrame = {
  cols: 80,
  rows: 24,
  data: '',
  sequence: 0,
  keyboard: { applicationCursor: true, applicationKeypad: true }
}
const noopUnsubscribe = () => () => {}

function contentsFor(id: number) {
  const send = vi.fn<(channel: string, payload: TerminalCompanionEvent) => void>()
  const frame = { detached: false, url, send }
  const sender = Object.assign(new EventEmitter(), {
    id,
    mainFrame: frame,
    isDestroyed: () => false,
    send
  }) as unknown as WebContents
  const invokeEvent = {
    sender,
    senderFrame: frame,
    frameId: 0,
    processId: id
  } as unknown as IpcMainInvokeEvent
  return { frame, sender, invokeEvent, send }
}

function held<T>() {
  let started!: () => void
  let settle!: (value: T) => void
  const began = new Promise<void>((resolve) => {
    started = resolve
  })
  return {
    began,
    capture: () => {
      started()
      return new Promise<T>((resolve) => {
        settle = resolve
      })
    },
    settle: (value: T) => settle?.(value)
  }
}

afterEach(() => {
  ptyOwnership.clear()
  ptyIncarnationById.clear()
  mocks.handlers.clear()
  mocks.events.clear()
  mocks.provider = undefined
  setPtyHostBindings({})
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function setupDesktopInput() {
  const primary = contentsFor(1)
  const dashboard = contentsFor(2)
  const emitted: string[] = []
  const outputListeners = new Set<() => void>()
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
        mocks.events.set(name, fn)
      },
      removeHandler: (name) => {
        mocks.handlers.delete(name)
      },
      removeAllListeners: (name) => {
        mocks.events.delete(name)
      }
    } satisfies PtyIpcSurface
  })
  const invoke = (name: string, event: IpcMainInvokeEvent, args: unknown): unknown =>
    (mocks.handlers.get(name) as (event: IpcMainInvokeEvent, args: unknown) => unknown)(event, args)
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

function sentFrames(companion: ReturnType<typeof contentsFor>) {
  return companion.send.mock.calls
    .map(([, event]) => event)
    .filter((event) => event.type === 'frame')
}

function sentControls(companion: ReturnType<typeof contentsFor>) {
  return companion.send.mock.calls
    .map(([, event]) => event)
    .filter((event) => event.type === 'control')
    .map((event) => event.state)
}

function openCompanion(fixture: ReturnType<typeof setupDesktopInput>, rendererId: number) {
  const companion = contentsFor(rendererId)
  const source = new AbortController()
  const endpoints = new EventEmitter()
  let connected = true
  const read = vi.fn(async () => screen)
  const doc = startCompanionDocument(
    fixture.runtime,
    companion.sender,
    companion.frame as unknown as WebFrameMain,
    url,
    { ptyId: id, signal: source.signal },
    () => connected,
    {
      firstFrame: screen,
      isCurrent: () => connected,
      read,
      write: fixture.write,
      reportCursorPosition: vi.fn(),
      onEndpointLost: (listener) => {
        endpoints.on('disconnect', listener)
        return () => endpoints.off('disconnect', listener)
      }
    },
    vi.fn()
  )!
  doc.painted(sentFrames(companion)[0].id)
  return {
    doc,
    companion,
    read,
    loseEndpoint: () => {
      connected = false
      endpoints.emit('disconnect')
    }
  }
}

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
