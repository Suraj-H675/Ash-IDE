import { EventEmitter } from 'node:events'
import {
  exerciseFramedPreviewPasteRebind,
  exerciseLaggingPreviewSnapshot,
  exercisePreviewPaintCatchup
} from './pty-desktop-preview-test-cases'
import type { TerminalPreviewConnectResult } from '../../../shared/terminal/replay/terminal-preview'
import { afterEach, expect, it, vi } from 'vitest'
import { TERMINAL_INPUT_CHUNK_MAX_BYTES } from '../../../shared/terminal/input/terminal-input'
import type { TerminalInputKind } from '../../../shared/terminal/input/terminal-input-kind'
import {
  writeRefused,
  type WriteSettlement
} from '../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { toSshExecutionHostId } from '../../../shared/execution-host'
import { sendLocalTerminalInputVerified } from '../../../renderer/src/runtime/runtime-local-terminal-verified-input'
import { LocalPtyProvider } from '../../providers/local-pty/local-pty-provider'
import { ptyIncarnations, ptyProcesses } from '../../providers/local-pty/local-pty-provider-state'
import type { IPtyProvider } from '../../providers/pty-provider-contract'
import { DegradedDaemonPtyProvider } from '../../daemon/providers/routing/degraded-daemon-pty-provider'
import { DaemonPtyAdapter } from '../../daemon/providers/adapter/daemon-pty-adapter'
import { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { RuntimeTerminalWriter } from '../../runtime/terminal/input/runtime-terminal-writer'
import { registerTerminalPreviewHandlers } from '../terminal-preview'
import { installPtyWriteIpcHandlers } from './ipc/write'
import { installPtyResizeVisibilityIpc } from './ipc/resize-visibility'
import { ptySizes } from './delivery/visibility-state'
import type { PtyIpcSession } from './session'
import { setPtyHostBindings, type PtyIpcSurface } from './pty-host-bindings'
import { ptyIncarnationById, ptyOwnership } from './provider/ownership-state'
import type { PtyRendererDelivery } from './session'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: never[]) => unknown>(),
  listeners: new Map<string, (...args: never[]) => void>(),
  provider: undefined as IPtyProvider | undefined
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: never[]) => unknown) =>
      mocks.handlers.set(name, handler),
    removeHandler: (name: string) => mocks.handlers.delete(name)
  }
}))
vi.mock('../../window/dashboard-popout-window', () => ({
  isDashboardPopoutRenderer: (sender: { id: number }) => sender.id === 2
}))
vi.mock('../ui', () => ({ isTrustedUIRenderer: (sender: { id: number }) => sender.id === 1 }))
vi.mock('./provider/registry', () => ({
  tryGetProviderForPty: () => mocks.provider,
  getLocalPtyProvider: () => mocks.provider,
  resolvePtyExecutionHost: () => 'local',
  publishColorQueryReplyColors: vi.fn()
}))

const pty = 'test-human-input'
const otherPty = 'other-human-input'
const prefix = 'p'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES)
const paste = `${prefix}TAIL`
const label = (data: string) => (data === prefix ? 'whole prefix' : data)

function fakeContents(id: number) {
  return Object.assign(new EventEmitter(), {
    id,
    mainFrame: { detached: false, url: 'file:///synthetic-workbench.html' },
    isDestroyed: () => false,
    send: vi.fn()
  })
}

export async function fixture() {
  const runtime = new OrcaRuntimeService({
    getRepo: () => undefined,
    getRepos: () => [],
    getSettings: () => ({})
  } as never)
  const provider = new DaemonPtyAdapter({
    socketPath: 'unused',
    tokenPath: 'unused',
    protocolVersion: 55
  })
  vi.spyOn(provider, 'hasPty').mockReturnValue(true)
  mocks.provider = provider
  const { client, activeSessionIds, sessionIncarnations } = provider as unknown as {
    activeSessionIds: Set<string>
    sessionIncarnations: Map<string, string>
    client: {
      notify(type: string, payload: { sessionId: string; data: string }): boolean
      request(
        type: string,
        payload: { sessionId: string; incarnationId?: string; data: string }
      ): Promise<unknown>
      notifyWithSettlement(
        type: string,
        payload: { sessionId: string; data: string }
      ): Promise<WriteSettlement>
      connected: boolean
      controlSocket: { destroyed: boolean }
      streamSocket: { destroyed: boolean }
      connectionGeneration: number
      supportsFencedDesktopInput: boolean
    }
  }
  const replacePair = (supportsFencedDesktopInput = true) => {
    client.connected = true
    client.controlSocket = { destroyed: false }
    client.streamSocket = { destroyed: false }
    client.connectionGeneration += 1
    client.supportsFencedDesktopInput = supportsFencedDesktopInput
  }
  replacePair()
  const delivered: { id: string; data: string }[] = []
  let canAccept = (_data: string, _id: string): boolean => true
  const strict = vi
    .spyOn(client, 'notifyWithSettlement')
    .mockResolvedValue(writeRefused('provider_cannot_settle'))
  const deliver = (sessionId: string, data: string) => {
    if (!canAccept(data, sessionId)) {
      return false
    }
    delivered.push({ id: sessionId, data })
    return true
  }
  const notify = vi.spyOn(client, 'notify').mockImplementation((type, { sessionId, data }) => {
    expect(['write', 'writeDesktopInput']).toContain(type)
    return deliver(sessionId, data)
  })
  const fenced = vi
    .spyOn(client, 'request')
    .mockImplementation(async (type, { sessionId, data, incarnationId }) => {
      expect(type).toBe('writeDesktopInput')
      expect(incarnationId).toBe(sessionIncarnations.get(sessionId))
      return { accepted: deliver(sessionId, data) }
    })
  runtime.setPtyController({
    write: (id, data) => provider.write(id, data),
    kill: () => true,
    resize: () => true,
    getForegroundProcess: async () => null,
    getSize: () => ({ cols: 80, rows: 24 })
  })
  for (const id of [pty, otherPty]) {
    runtime.registerPty(id, 'synthetic::/tmp/fixture', null, {
      tabId: id,
      leafId: '4ac42075-c0ee-4bdc-9b2e-f50a99e98813',
      incarnationId: 'incarnation-one'
    })
    ptyOwnership.set(id, 'local')
    ptyIncarnationById.set(id, 'incarnation-one')
    activeSessionIds.add(id)
    sessionIncarnations.set(id, 'incarnation-one')
    runtime.seedHeadlessTerminal(id, 'shell')
  }

  const main = fakeContents(1)
  const dashboard = fakeContents(2)
  const event = (sender: ReturnType<typeof fakeContents>) => ({
    sender,
    senderFrame: sender.mainFrame
  })
  const mainWindow = {
    isDestroyed: () => false,
    webContents: main
  } as unknown as PtyRendererDelivery
  setPtyHostBindings({
    ipc: {
      handle: (name, handler) => {
        mocks.handlers.set(name, handler)
      },
      on: (name, listener) => {
        mocks.listeners.set(name, listener)
      },
      removeHandler: (name) => {
        mocks.handlers.delete(name)
      },
      removeAllListeners: (name) => {
        mocks.listeners.delete(name)
      }
    } satisfies PtyIpcSurface
  })

  const invoke = (name: string, sender: ReturnType<typeof fakeContents>, args: unknown) =>
    (mocks.handlers.get(name) as (event: unknown, args: unknown) => unknown)(event(sender), args)
  const send = (id: string, data: string, inputKind: TerminalInputKind = 'driving') =>
    (mocks.listeners.get('pty:write') as (event: unknown, args: unknown) => void)(event(main), {
      id,
      data,
      inputKind
    })
  installPtyWriteIpcHandlers({ mainWindow, runtime })
  installPtyResizeVisibilityIpc({ mainWindow, runtime } as PtyIpcSession)
  registerTerminalPreviewHandlers(runtime)
  const generations = new Map<string, string>()
  const dashboardConnect = (
    id: string,
    previousGeneration?: string
  ): Promise<TerminalPreviewConnectResult> =>
    invoke('terminalPreview:connect', dashboard, {
      ptyId: id,
      opts: { previousGeneration }
    }) as Promise<TerminalPreviewConnectResult>
  const dashboardPaint = (id: string, generation: string, sender = dashboard) =>
    invoke('terminalPreview:painted', sender, { ptyId: id, generation })
  const connectAndPaint = async (id: string) => {
    const current = await dashboardConnect(id)
    expect(current).toMatchObject({
      snapshot: expect.anything(),
      localPaint: { canAcknowledge: true }
    })
    const generation = current.localPaint!.generation
    expect(dashboardPaint(id, generation)).toBe(true)
    generations.set(id, generation)
    return generation
  }
  const initialGeneration = await connectAndPaint(pty)
  const bridge = {
    writeAccepted: (id: string, data: string, inputKind: TerminalInputKind, options?: object) =>
      Promise.resolve(
        invoke('pty:writeAccepted', main, { id, data, inputKind, ...options }) as
          | boolean
          | Promise<boolean>
      ),
    write: send
  }
  return {
    delivered,
    send,
    sendVerified: (
      id: string,
      data: string,
      inputKind: TerminalInputKind,
      options?: { requireWriteSettlement?: true }
    ) => sendLocalTerminalInputVerified(bridge, id, data, inputKind, options),
    replacePair,
    clearIncarnation(id: string) {
      ptyIncarnationById.delete(id)
      sessionIncarnations.delete(id)
    },
    async attachLegacy(target: IPtyProvider, id: string, incarnationId?: string) {
      fenced.mockResolvedValueOnce({
        isNew: false,
        snapshot: null,
        pid: 1,
        shellState: 'ready',
        ...(incarnationId ? { incarnationId } : {})
      })
      const result = await target.spawn({ cols: 80, rows: 24, sessionId: id, attachOnly: true })
      expect(result).toMatchObject({ id, isReattach: true })
      expect(result.incarnationId).toBe(incarnationId)
      expect(fenced).toHaveBeenLastCalledWith(
        'createOrAttach',
        expect.objectContaining({ sessionId: id })
      )
      fenced.mockClear()
    },
    claimViewport: (claim: Promise<boolean>) => {
      vi.spyOn(runtime, 'claimRemoteDesktopHost').mockReturnValueOnce(claim)
      const listener = mocks.listeners.get('pty:claimViewport') as (
        event: unknown,
        args: unknown
      ) => void
      listener(event(main), { id: pty, cols: 80, rows: 24 })
    },
    notify,
    fenced,
    provider,
    strict,
    main,
    dashboard,
    setAcceptance: (accepts: typeof canAccept) => {
      canAccept = accepts
    },
    runtime,
    resize: (id: string, cols: number, rows: number) => {
      vi.spyOn(provider, 'resize').mockImplementationOnce(() => {})
      const listener = mocks.listeners.get('pty:resize') as (event: unknown, args: unknown) => void
      listener(event(main), { id, cols, rows })
    },
    dashboardConnect,
    dashboardPaint,
    connectAndPaint,
    initialGeneration,
    dashboardInput: (id: string, data: string, generation = generations.get(id)) =>
      invoke('terminalPreview:input', dashboard, {
        ptyId: id,
        generation,
        data
      }) as Promise<boolean>,
    close: () => {
      main.emit('destroyed')
      dashboard.emit('destroyed')
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  setPtyHostBindings({})
  ptyOwnership.clear()
  ptyIncarnationById.clear()
  ptyIncarnations.clear()
  ptyProcesses.clear()
  ptySizes.clear()
  mocks.handlers.clear()
  mocks.listeners.clear()
  mocks.provider = undefined
})

it('keeps a subscribed dashboard key out of the middle of a workbench paste without blocking another PTY', async () => {
  const f = await fixture()
  try {
    f.send(pty, paste)
    expect(f.delivered.map(({ data }) => data)).toEqual([prefix])
    const key = f.dashboardInput(pty, 'K')
    f.send(otherPty, 'independent')
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix', 'independent'])
    expect(await key).toBe(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.delivered.map(({ data }) => label(data))).toEqual([
      'whole prefix',
      'independent',
      'TAIL',
      'K'
    ])
  } finally {
    f.close()
  }
})

it('does not retry a verified desktop paste once its first chunk could have been delivered', async () => {
  const f = await fixture()
  try {
    let suffixAttempts = 0
    f.setAcceptance((data) => data !== 'TAIL' || ++suffixAttempts > 1)
    const result = await f.sendVerified(pty, paste, 'driving').catch((e: Error) => e.message)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix'])
    expect(suffixAttempts).toBe(1)
    expect(result).toMatch(/acknowledgment unavailable|partial_write/i)
  } finally {
    f.close()
  }
})

it('drops pending dashboard input as soon as that document closes and keeps the workbench paste flowing', async () => {
  const f = await fixture()
  try {
    f.send(pty, paste)
    const key = f.dashboardInput(pty, 'closed dashboard key')
    f.dashboard.emit('render-process-gone')
    expect(await key).toBe(false)
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix', 'TAIL'])
  } finally {
    f.close()
  }
})

it('does not deliver a dashboard keystroke that retires during the fenced writer yield', async () => {
  const f = await fixture()
  const writeChunks = RuntimeTerminalWriter.prototype.writeChunks
  vi.spyOn(RuntimeTerminalWriter.prototype, 'writeChunks').mockImplementation(function (
    this: RuntimeTerminalWriter,
    id,
    data,
    options
  ) {
    return writeChunks.call(this, id, data, {
      ...options,
      beforeWrite: (id) => {
        const before = options.beforeWrite?.(id)
        queueMicrotask(() => f.dashboard.emit('did-navigate'))
        return before
      }
    })
  })
  try {
    expect(await f.dashboardInput(pty, 'retired during yield')).toBe(false)
    expect(f.delivered).toHaveLength(0)
  } finally {
    f.close()
  }
})

it('refuses local dashboard input without a subscribed view', async () => {
  const f = await fixture()
  try {
    expect(await f.dashboardInput(otherPty, 'unsubscribed')).toBe(false)
    expect(f.delivered).toHaveLength(0)
  } finally {
    f.close()
  }
})

it('waits for fenced server admission and does not replay uncertain delivery', async () => {
  const f = await fixture()
  try {
    let finish!: (reply: unknown) => void
    f.fenced.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    let settled = false
    const pending = f.sendVerified(pty, 'A', 'driving').then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(f.notify).not.toHaveBeenCalled()
    finish({ accepted: true })
    await pending
    expect(settled).toBe(true)
    f.fenced.mockRejectedValueOnce(new Error('synthetic lost acknowledgment'))
    await expect(f.sendVerified(pty, 'B', 'driving')).rejects.toThrow(/acknowledgment unavailable/)
    expect(f.fenced).toHaveBeenCalledTimes(2)
    expect(f.notify).not.toHaveBeenCalled()
  } finally {
    f.close()
  }
})

it('preserves an idle older-owner key but refuses multi-chunk input on that pair', async () => {
  const f = await fixture()
  try {
    f.replacePair(false)
    await f.attachLegacy(f.provider, pty, 'incarnation-one')
    expect(await f.sendVerified(pty, 'older-owner key', 'driving')).toBe(true)
    expect(await f.sendVerified(pty, paste, 'driving')).toBe(false)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('write', {
      sessionId: pty,
      data: 'older-owner key'
    })
    expect(f.fenced).not.toHaveBeenCalled()
  } finally {
    f.close()
  }
})

it('does not queue a legacy workbench key behind an unresolved viewport claim', async () => {
  const f = await fixture()
  try {
    f.replacePair(false)
    await f.attachLegacy(f.provider, pty, 'incarnation-one')
    let claimed!: (value: boolean) => void
    f.claimViewport(
      new Promise((resolve) => {
        claimed = resolve
      })
    )
    expect(await f.sendVerified(pty, 'blocked by claim', 'driving')).toBe(false)
    expect(f.notify).not.toHaveBeenCalled()
    claimed(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.notify).not.toHaveBeenCalled()
    expect(await f.sendVerified(pty, 'new idle key', 'driving')).toBe(true)
    expect(f.delivered).toEqual([{ id: pty, data: 'new idle key' }])
  } finally {
    f.close()
  }
})

it('never sends queued input or a paste remainder on a replacement pair, even for the same PTY', async () => {
  const f = await fixture()
  try {
    f.send(pty, paste)
    const key = f.dashboardInput(pty, 'old pair key')
    f.replacePair()
    expect(await key).toBe(false)
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix'])
    expect(await f.dashboardInput(pty, 'cannot use old snapshot on new pair')).toBe(false)
    await f.connectAndPaint(pty)
    expect(await f.dashboardInput(pty, 'fresh key')).toBe(true)
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix', 'fresh key'])
  } finally {
    f.close()
  }
})

it('keeps query replies out of the human queue and bounds the number of waiting writes', async () => {
  const f = await fixture()
  try {
    f.send(pty, paste)
    const queued = Array.from({ length: 64 }, (_, n) => f.dashboardInput(pty, `key-${n}`))
    expect(await f.dashboardInput(pty, 'not admitted')).toBe(false)
    f.send(pty, 'terminal reply', 'query-reply')
    expect(f.delivered.map(({ data }) => label(data))).toEqual(['whole prefix', 'terminal reply'])
    expect((await Promise.all(queued)).every((value) => value === true)).toBe(true)
    expect(f.delivered.slice(2).map(({ data }) => data)).toEqual([
      'TAIL',
      ...Array.from({ length: 64 }, (_, n) => `key-${n}`)
    ])
  } finally {
    f.close()
  }
})

it('never retries an ordinary local refusal and chooses the clean legacy path before touching a transport', async () => {
  const f = await fixture()
  try {
    let attempts = 0
    f.setAcceptance(() => ++attempts > 1)
    expect(await f.sendVerified(pty, 'refused once', 'driving')).toBe(false)
    expect(attempts).toBe(1)
    expect(f.delivered).toHaveLength(0)
    ptyOwnership.set(pty, toSshExecutionHostId('synthetic-legacy'))
    expect(await f.sendVerified(pty, 'strict', 'driving', { requireWriteSettlement: true })).toBe(
      false
    )
    expect(f.strict).toHaveBeenCalledExactlyOnceWith('write', { sessionId: pty, data: 'strict' })
    expect(attempts).toBe(1)
    expect(f.delivered).toHaveLength(0)
    expect(await f.sendVerified(pty, 'legacy writer', 'driving')).toBe(true)
    expect(f.delivered).toEqual([{ id: pty, data: 'legacy writer' }])
  } finally {
    f.close()
  }
})

it('refuses strict local input on an old owner before even requesting a generic socket flush', async () => {
  const f = await fixture()
  try {
    f.replacePair(false)
    await f.attachLegacy(f.provider, pty, 'incarnation-one')
    f.strict.mockResolvedValueOnce({ outcome: 'accepted' })
    expect(
      await f.sendVerified(pty, 'strict local', 'driving', { requireWriteSettlement: true })
    ).toBe(false)
    expect(f.strict).not.toHaveBeenCalled()
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.fenced).not.toHaveBeenCalled()
  } finally {
    f.close()
  }
})

it('requires a subscribed dashboard and a verified local owner even in degraded mode', async () => {
  const f = await fixture()
  const fallback = {
    hasPty: vi.fn(() => true),
    onExit: () => () => {},
    onData: () => () => {},
    write: vi.fn(() => true)
  }
  const degraded = new DegradedDaemonPtyProvider({
    current: f.provider,
    legacy: [],
    fallback: fallback as unknown as IPtyProvider
  })
  mocks.provider = degraded
  try {
    expect(await f.dashboardInput(otherPty, 'unsubscribed degraded input')).toBe(false)
    expect(await f.dashboardInput(pty, 'unverified owner')).toBe(false)
    f.send(pty, 'no fallback lookup')
    expect(fallback.hasPty).not.toHaveBeenCalled()
    expect(fallback.write).not.toHaveBeenCalled()
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.fenced).not.toHaveBeenCalled()
  } finally {
    degraded.disposeProviderOnly()
    f.close()
  }
})

it('allows only an immediate raw key on an explicitly attached older pair with no incarnation reply', async () => {
  const f = await fixture()
  f.clearIncarnation(pty)
  try {
    // A modern pair missing the incarnation and an older pair with only active/listed state both refuse.
    expect(await f.sendVerified(pty, 'missing modern identity', 'driving')).toBe(false)
    f.replacePair(false)
    expect(await f.sendVerified(pty, 'never attached', 'driving')).toBe(false)
    expect(f.notify).not.toHaveBeenCalled()
    await f.attachLegacy(f.provider, pty)
    f.send(pty, 'idle main key')
    expect(f.delivered).toEqual([{ id: pty, data: 'idle main key' }])
    await f.connectAndPaint(pty)
    const dashboard = f.dashboardInput(pty, 'idle dashboard key')
    // Bytes go straight to the captured pair, before a navigation, event turn or queue could replace it.
    expect(f.delivered.at(-1)).toEqual({ id: pty, data: 'idle dashboard key' })
    expect(await dashboard).toBe(true)
    f.dashboard.emit('did-navigate')
    expect(await f.dashboardInput(pty, 'retired dashboard')).toBe(false)
    expect(
      await f.sendVerified(pty, 'strict unknown identity', 'driving', {
        requireWriteSettlement: true
      })
    ).toBe(false)
    expect(await f.sendVerified(pty, paste, 'driving')).toBe(false)
    const reattaching = f.attachLegacy(f.provider, pty)
    f.send(pty, 'not during a same-id reattach')
    expect(f.notify).toHaveBeenCalledTimes(2)
    await reattaching
    f.replacePair(false)
    expect(
      await f.sendVerified(pty, 'replacement pair cannot borrow the old attach', 'driving')
    ).toBe(false)
    expect(f.notify).toHaveBeenCalledTimes(2)
    expect(f.strict).not.toHaveBeenCalled()
    expect(f.fenced).not.toHaveBeenCalled()
  } finally {
    f.close()
  }
})

it('uses the degraded resolver for an established legacy daemon owner without probing other owners', async () => {
  const f = await fixture()
  const fallback = {
    hasPty: vi.fn(() => true),
    listProcesses: vi.fn(async () => []),
    onExit: () => () => {},
    onData: () => () => {},
    write: vi.fn(() => true)
  }
  const degraded = new DegradedDaemonPtyProvider({
    current: f.provider,
    legacy: [],
    fallback: fallback as unknown as IPtyProvider
  })
  const list = vi.spyOn(f.provider, 'listProcesses').mockResolvedValue([])
  // Initial attach owner resolution is allowed; write capture must never run it again.
  list.mockResolvedValueOnce([{ id: pty, cwd: '/tmp', title: '' }])
  mocks.provider = degraded
  f.clearIncarnation(pty)
  f.replacePair(false)
  try {
    await f.attachLegacy(degraded, pty)
    list.mockClear()
    fallback.listProcesses.mockClear()
    expect(await f.sendVerified(pty, 'known older key', 'driving')).toBe(true)
    expect(
      await f.sendVerified(pty, 'strict older key', 'driving', { requireWriteSettlement: true })
    ).toBe(false)
    expect(f.delivered).toEqual([{ id: pty, data: 'known older key' }])
    expect(list).not.toHaveBeenCalled()
    expect(fallback.listProcesses).not.toHaveBeenCalled()
    expect(fallback.hasPty).not.toHaveBeenCalled()
    expect(fallback.write).not.toHaveBeenCalled()
  } finally {
    degraded.disposeProviderOnly()
    f.close()
  }
})

it('uses an established fresh in-process fallback and refuses a stale fallback process', async () => {
  const f = await fixture()
  const fallback = new LocalPtyProvider()
  const localWrite = vi.fn()
  vi.spyOn(fallback, 'spawn').mockImplementation(async () => {
    ptyIncarnations.set(pty, 'incarnation-one')
    ptyProcesses.set(pty, { write: localWrite } as never)
    return { id: pty, incarnationId: 'incarnation-one' }
  })
  const degraded = new DegradedDaemonPtyProvider({ current: f.provider, legacy: [], fallback })
  mocks.provider = degraded
  try {
    await degraded.spawn({ cols: 80, rows: 24 })
    await f.connectAndPaint(pty)
    // The workbench and subscribed dashboard use the same real captured in-process endpoint.
    expect(
      await f.sendVerified(pty, 'strict fallback write', 'driving', {
        requireWriteSettlement: true
      })
    ).toBe(true)
    f.send(pty, paste)
    const dashboard = f.dashboardInput(pty, 'after paste')
    expect(localWrite.mock.calls.map(([data]) => label(data))).toEqual([
      'strict fallback write',
      'whole prefix'
    ])
    expect(await dashboard).toBe(true)
    expect(localWrite.mock.calls.map(([data]) => label(data))).toEqual([
      'strict fallback write',
      'whole prefix',
      'TAIL',
      'after paste'
    ])

    f.send(pty, paste)
    const retired = f.dashboardInput(pty, 'never on successor')
    const successor = vi.fn()
    ptyProcesses.set(pty, { write: successor } as never)
    ptyIncarnations.set(pty, 'successor-incarnation')
    expect(await retired).toBe(false)
    expect(successor).not.toHaveBeenCalled()
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.fenced).not.toHaveBeenCalled()
  } finally {
    degraded.disposeProviderOnly()
    f.close()
  }
})

it('refuses Dashboard input encoded by the old parser while a replacement snapshot is pending', async () => {
  const f = await fixture()
  let release!: (snapshot: { data: string; cols: number; rows: number; seq: number }) => void
  vi.spyOn(f.runtime, 'serializeTerminalBuffer').mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve
    })
  )
  f.resize(pty, 90, 24)
  expect(await f.dashboardInput(pty, 'before replacement connect')).toBe(false)
  const connecting = f.dashboardConnect(pty)
  try {
    // DECCKM switched to application cursor mode while the replacement is being captured. The
    // old preview would still encode Up as CSI A, not the application's expected SS3 A.
    expect(await f.dashboardInput(pty, '\x1b[A')).toBe(false)
    expect(await f.dashboardInput(pty, 'old bracketless paste')).toBe(false)
    expect(f.delivered).toHaveLength(0)
    f.runtime.onPtyData(pty, '\x1b[?1h', performance.now())
    release({ data: '\x1b[?1h', cols: 90, rows: 24, seq: f.runtime.getPtyOutputSequence(pty) })
    const replacement = await connecting
    expect(replacement.localPaint?.canAcknowledge).toBe(true)
    const generation = replacement.localPaint!.generation
    expect(await f.dashboardInput(pty, 'before paint', generation)).toBe(false)
    expect(f.dashboardPaint(pty, f.initialGeneration)).toBe(false)
    expect(f.dashboardPaint(pty, generation, f.main)).toBe(false)
    const openingFrame = f.dashboard.mainFrame
    f.dashboard.mainFrame = { ...openingFrame }
    expect(f.dashboardPaint(pty, generation)).toBe(false)
    f.dashboard.mainFrame = openingFrame
    expect(await f.dashboardInput(pty, 'stale ack did not unlock', generation)).toBe(false)
    expect(f.dashboardPaint(pty, generation)).toBe(true)
    expect(await f.dashboardInput(pty, 'old in-flight request')).toBe(false)
    expect(await f.dashboardInput(pty, '\x1bOA', generation)).toBe(true)
    expect(f.delivered).toEqual([{ id: pty, data: '\x1bOA' }])
  } finally {
    release({ data: '', cols: 90, rows: 24, seq: 1 })
    await connecting
    f.close()
  }
})

it.each(['contiguous', 'gap', 'overflow'] as const)(
  'issues paint readiness only for a contiguous captured suffix (%s)',
  async (mode) => {
    const f = await fixture()
    const snapshot = { data: 'known frame', cols: 80, rows: 24, seq: 10 }
    let append!: (data: string, meta: { seq: number; rawLength: number }) => void
    vi.spyOn(f.runtime, 'subscribeToTerminalData').mockImplementationOnce((_id, listener) => {
      append = listener
      return () => {}
    })
    const snapshots = vi.spyOn(f.runtime, 'serializeTerminalBuffer')
    vi.spyOn(f.runtime, 'getPtyOutputSequence').mockReturnValue(
      mode === 'overflow' ? 10 : (mode === 'contiguous' ? 10 : 11) + '\x1b[?1h'.length
    )
    if (mode === 'overflow') {
      snapshots.mockImplementation(async () => {
        const flood = 'z'.repeat(257 * 1024)
        append(flood, { seq: 10 + flood.length, rawLength: flood.length })
        return snapshot
      })
    } else {
      snapshots.mockImplementationOnce(async () => {
        const data = '\x1b[?1h'
        append(data, {
          seq: (mode === 'contiguous' ? 10 : 11) + data.length,
          rawLength: data.length
        })
        return snapshot
      })
    }
    try {
      const result = await f.dashboardConnect(pty)
      const generation = result.localPaint!.generation
      expect(result.localPaint!.canAcknowledge).toBe(mode === 'contiguous')
      expect(result.resyncRequired).toBe(mode === 'overflow' ? true : undefined)
      expect(await f.dashboardInput(pty, 'premature key', generation)).toBe(false)
      expect(f.dashboardPaint(pty, generation)).toBe(mode === 'contiguous')
      expect(await f.dashboardInput(pty, 'paint verified key', generation)).toBe(
        mode === 'contiguous'
      )
    } finally {
      f.close()
    }
  }
)

it('pauses a live preview on overflow even while its old renderer still owes output credit', async () => {
  const f = await fixture()
  let append!: (data: string, meta: { seq: number; rawLength: number }) => void
  vi.spyOn(f.runtime, 'subscribeToTerminalData').mockImplementationOnce((_id, listener) => {
    append = listener
    return () => {}
  })
  try {
    const generation = await f.connectAndPaint(pty)
    expect(await f.dashboardInput(pty, 'before any gap')).toBe(true)
    const flood = 'z'.repeat(900 * 1024)
    append(flood, { seq: flood.length, rawLength: flood.length })
    expect(f.dashboard.send).toHaveBeenCalledWith('terminalPreview:data', {
      type: 'input-paused',
      ptyId: pty,
      generation
    })
    expect(f.dashboard.send).not.toHaveBeenCalledWith('terminalPreview:data', {
      type: 'resync',
      ptyId: pty,
      generation
    })
    expect(await f.dashboardInput(pty, 'cannot encode input through overflow')).toBe(false)
    expect(f.dashboardPaint(pty, generation)).toBe(false)
    expect(f.delivered).toEqual([{ id: pty, data: 'before any gap' }])
  } finally {
    f.close()
  }
})

it('rejects a snapshot missing output from before subscribe', async () =>
  exerciseLaggingPreviewSnapshot(await fixture(), pty))

it.each(['same-view', 'wrong-generation', 'unframed-payload', 'before-first-write'] as const)(
  'finishes only an already-started framed paste across an exact rendering rebind (%s)',
  async (scenario) => exerciseFramedPreviewPasteRebind(await fixture(), pty, paste, scenario)
)

it('does not unlock the first paint if a host mode change arrived after snapshot completion', async () =>
  exercisePreviewPaintCatchup(await fixture(), pty))
