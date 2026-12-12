import '../../pty-subprocess/testing/mock-descendant-sweep'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockSubprocess } from '../../providers/adapter/testing/daemon-pty-adapter-test-harness'
import { HeadlessEmulator } from '../../emulation/headless-emulator'
import { Session } from '../../sessions/session'
import type { DaemonClientConnections } from '../daemon-client-connections'
import type { DaemonSessionAttachments } from '../daemon-session-attachments'
import { DaemonServer } from '../daemon-server'
import { DaemonEndpointLifecycle } from '../../endpoint/publication/daemon-endpoint-lifecycle'
import { DaemonPtyAdapter } from '../../providers/adapter/daemon-pty-adapter'
import { attemptStablePaneAttach } from '../../../ipc/pty/pane/stable-pane-attach'
import type { TerminalCompanionFrame } from '../../../../shared/terminal/replay/terminal-keyboard-companion'
import type { BoundCursorPositionReport } from '../../protocol/daemon-rpc-contract'
import { parseStandardCursorPositionReply } from '../../../runtime/terminal-model-query-authority'

const fixtureToken = 'synthetic-not-an-endpoint'
vi.mock('../daemon-client-connections', async (original) => {
  const actual = await original<{ DaemonClientConnections: typeof DaemonClientConnections }>()
  return {
    DaemonClientConnections: class extends actual.DaemonClientConnections {
      constructor(options: ConstructorParameters<typeof actual.DaemonClientConnections>[0]) {
        super({ ...options, token: fixtureToken })
      }
    }
  }
})
// Exercise routing and host identities, not host-wide admission or process monitoring.
vi.mock('../../admission/daemon-automatic-work-guard', () => ({
  DaemonAutomaticWorkGuard: class {}
}))

class Wire extends EventEmitter {
  destroyed = false
  readonly events: unknown[] = []
  desktopInputWriteVersion: number | undefined
  keyboardCompanionVersion: number | undefined
  passiveRestoreVersion: number | undefined
  private next = 0
  private readonly pending = new Map<string, (value: unknown) => void>()
  setKeepAlive() {}
  get socket(): Socket {
    return this as unknown as Socket
  }
  frame(value: unknown) {
    this.emit('data', Buffer.from(`${JSON.stringify(value)}\n`))
  }
  write(bytes: string, done?: () => void): boolean {
    const reply: {
      type?: string
      id?: string
      ok?: boolean
      payload?: unknown
      error?: string
      desktopInputWriteVersion?: number
      keyboardCompanionVersion?: number
      passiveRestoreVersion?: number
    } = JSON.parse(bytes)
    if (reply.type === 'hello') {
      this.desktopInputWriteVersion = reply.desktopInputWriteVersion
      this.keyboardCompanionVersion = reply.keyboardCompanionVersion
      this.passiveRestoreVersion = reply.passiveRestoreVersion
    }
    if (reply.type === 'event') {
      this.events.push(reply)
    }
    const resolve = reply.id ? this.pending.get(reply.id) : undefined
    if (resolve && reply.id) {
      this.pending.delete(reply.id)
      resolve(reply.ok ? reply.payload : Promise.reject(new Error(reply.error)))
    }
    done?.()
    return true
  }
  request(type: string, payload: unknown): Promise<unknown> {
    const id = String(++this.next)
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      this.frame({ id, type, payload })
    })
  }
  destroy() {
    if (!this.destroyed) {
      this.destroyed = true
      this.emit('close')
    }
  }
}

// Real server hello, request, admission and host; never call server.start() or create an OS socket.
function fixture() {
  const child = createMockSubprocess()
  const spawn = vi.fn(async () => child)
  vi.spyOn(DaemonEndpointLifecycle.prototype, 'hasLostOwnership').mockReturnValue(false)
  vi.stubEnv('ORCA_DAEMON_STREAM_BACKLOG_FILE', undefined)
  const server = new DaemonServer({
    socketPath: 'unused',
    tokenPath: 'unused',
    protocolVersion: 55,
    clientlessPolicy: 'persist',
    spawnSubprocess: spawn
  })
  const { host } = server
  const { connections, attachments, stopStreamBacklogProbe } = server as unknown as {
    connections: DaemonClientConnections
    attachments: DaemonSessionAttachments
    stopStreamBacklogProbe: () => void
  }
  function hello(id: string, role: 'control' | 'stream') {
    const wire = new Wire()
    connections.accept(wire.socket)
    wire.frame({ type: 'hello', version: 55, token: fixtureToken, clientId: id, role })
    return wire
  }
  async function attach(wire: Wire, attachOnly = false) {
    const result = await wire.request('createOrAttach', {
      sessionId: 'pane',
      cols: 80,
      rows: 24,
      attachOnly
    })
    expect(result).not.toHaveProperty('attachToken')
    expect(result).not.toHaveProperty('reader')
    return (result as { incarnationId: string }).incarnationId
  }
  return {
    host,
    child,
    spawn,
    attachments,
    hello,
    attach,
    close: async () => {
      stopStreamBacklogProbe()
      connections.dispose()
      await host.dispose()
    }
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function readLiveScreen(control: Wire, incarnationId: string, attachmentId?: string) {
  return control.request('getAttachedLiveScreen', {
    sessionId: 'pane',
    incarnationId,
    attachmentId
  })
}

it('acknowledges a desktop payload only to its active original pair and physical incarnation', async () => {
  const f = fixture()
  try {
    const control = f.hello('desktop-a', 'control')
    const stream = f.hello('desktop-a', 'stream')
    const unrelated = f.hello('desktop-b', 'control')
    f.hello('desktop-b', 'stream')
    expect([control.desktopInputWriteVersion, stream.desktopInputWriteVersion]).toEqual([1, 1])
    const incarnationId = await f.attach(control)
    const input = { sessionId: 'pane', incarnationId, data: 'first key' }
    expect(await unrelated.request('writeDesktopInput', input)).toEqual({ accepted: false })
    expect(await control.request('writeDesktopInput', input)).toEqual({ accepted: true })
    expect(f.child.write).toHaveBeenCalledExactlyOnceWith('first key')
    f.child._simulateExit(0)
    const successor = createMockSubprocess()
    f.spawn.mockResolvedValueOnce(successor)
    const nextIncarnation = await f.attach(control)
    expect(nextIncarnation).not.toBe(incarnationId)
    expect(await control.request('writeDesktopInput', input)).toEqual({ accepted: false })
    expect(successor.write).not.toHaveBeenCalled()
    expect(
      await control.request('writeDesktopInput', {
        ...input,
        incarnationId: nextIncarnation,
        data: 'new key'
      })
    ).toEqual({ accepted: true })
    expect(successor.write).toHaveBeenCalledExactlyOnceWith('new key')
  } finally {
    await f.close()
  }
})

function passiveRestore(control: Wire, incarnationId: string) {
  return control.request('restoreSavedAgent', {
    sessionId: 'pane',
    incarnationId,
    cols: 80,
    rows: 24
  })
}

it('restores only the original live owner without displacing another desktop or creating a shell', async () => {
  const f = fixture()
  try {
    const a = f.hello('A', 'control')
    const stream = f.hello('A', 'stream')
    const b = f.hello('B', 'control')
    f.hello('B', 'stream')
    expect([a.passiveRestoreVersion, stream.passiveRestoreVersion]).toEqual([1, 1])
    const id = await f.attach(a)
    const viewer = f.attachments.boundSnapshotReader('pane', id, a.socket)!
    await expect(passiveRestore(b, id)).rejects.toThrow()
    await expect(passiveRestore(a, 'different')).rejects.toThrow()
    await expect(passiveRestore(a, '')).rejects.toThrow()
    expect(viewer.isCurrent()).toBe(true)
    await expect(passiveRestore(a, id)).resolves.toMatchObject({ isNew: false, incarnationId: id })
    expect(viewer.isCurrent()).toBe(true)
    f.child._simulateExit(0)
    await expect(passiveRestore(a, id)).rejects.toThrow()
    expect(f.spawn).toHaveBeenCalledTimes(1)
    const successor = createMockSubprocess()
    f.spawn.mockResolvedValueOnce(successor)
    const fresh = await f.attach(b)
    expect(fresh).not.toBe(id)
    await expect(passiveRestore(a, id)).rejects.toThrow()
    expect(f.attachments.boundSnapshotReader('pane', fresh, b.socket)?.isCurrent()).toBe(true)
    expect(f.spawn).toHaveBeenCalledTimes(2)
    expect(successor.write).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('reattaches to an unowned surviving process after the previous desktop disconnects', async () => {
  const f = fixture()
  try {
    const original = f.hello('A', 'control')
    const stream = f.hello('A', 'stream')
    const id = await f.attach(original)
    original.destroy()
    stream.destroy()
    const next = f.hello('B', 'control')
    f.hello('B', 'stream')
    await expect(passiveRestore(next, id)).resolves.toMatchObject({
      isNew: false,
      incarnationId: id
    })
    expect(f.spawn).toHaveBeenCalledTimes(1)
    expect(f.attachments.boundSnapshotReader('pane', id, next.socket)?.isCurrent()).toBe(true)
  } finally {
    await f.close()
  }
})

function stableAttach(control: Wire, incarnationId: string) {
  return control.request('createOrAttach', {
    sessionId: 'pane',
    cols: 80,
    rows: 24,
    attachOnly: true,
    stableRestoreIncarnationId: incarnationId
  })
}

it('admits only bounded coordinates from the exact original attachment and control/stream pair', async () => {
  const f = fixture()
  try {
    const a = f.hello('A', 'control')
    const stream = f.hello('A', 'stream')
    const b = f.hello('B', 'control')
    f.hello('B', 'stream')
    const incarnationId = await f.attach(a)
    const bound = f.attachments.boundSnapshotReader('pane', incarnationId, a.socket)!
    const report = {
      sessionId: 'pane',
      incarnationId,
      attachmentId: bound.attachmentId,
      row: 2,
      col: 9
    }
    for (const refused of [
      { ...report, attachmentId: undefined },
      { ...report, row: 0 },
      { ...report, row: 25 },
      { ...report, col: 82 },
      { ...report, col: 1.5 },
      { ...report, col: '9' },
      { ...report, row: undefined, data: 'not a cursor report' }
    ]) {
      expect(await a.request('reportAttachedCursorPosition', refused)).toEqual({ accepted: false })
    }
    expect(await b.request('reportAttachedCursorPosition', report)).toEqual({ accepted: false })
    expect(await a.request('reportAttachedCursorPosition', report)).toEqual({ accepted: true })
    expect(f.child.write).toHaveBeenCalledExactlyOnceWith('\x1b[2;9R')

    stream.destroy()
    f.hello('A', 'stream')
    expect(await a.request('reportAttachedCursorPosition', report)).toEqual({ accepted: false })
    expect(await f.attach(a, true)).toBe(incarnationId)
    const replacement = f.attachments.boundSnapshotReader('pane', incarnationId, a.socket)!
    expect(replacement.attachmentId).not.toBe(bound.attachmentId)
    expect(await a.request('reportAttachedCursorPosition', report)).toEqual({ accepted: false })
    expect(f.child.write).toHaveBeenCalledTimes(1)
    expect(
      await a.request('reportAttachedCursorPosition', {
        ...report,
        attachmentId: replacement.attachmentId
      })
    ).toEqual({ accepted: true })
    expect(f.child.write).toHaveBeenCalledTimes(2)
  } finally {
    await f.close()
  }
})

it('round-trips the real xterm one-past-right-edge CPR against the bound live geometry', async () => {
  const f = fixture()
  const replies: string[] = []
  const parser = new HeadlessEmulator({
    cols: 80,
    rows: 24,
    onQueryReply: (reply) => replies.push(reply)
  })
  try {
    const a = f.hello('A', 'control')
    f.hello('A', 'stream')
    const incarnationId = await f.attach(a)
    const bound = f.attachments.boundSnapshotReader('pane', incarnationId, a.socket)!
    await parser.write(`${'A'.repeat(80)}\x1b[6n`, { forwardQueryReplies: true })
    expect(replies).toEqual(['\x1b[1;81R'])
    const coordinates = parseStandardCursorPositionReply(replies[0])!
    const report = {
      sessionId: 'pane',
      incarnationId,
      attachmentId: bound.attachmentId,
      ...coordinates
    }
    expect(await a.request('reportAttachedCursorPosition', report)).toEqual({ accepted: true })
    expect(f.child.write).toHaveBeenCalledExactlyOnceWith(replies[0])
    expect(await a.request('reportAttachedCursorPosition', { ...report, col: 82 })).toEqual({
      accepted: false
    })
    vi.spyOn(Session.prototype, 'getAppliedSize').mockReturnValueOnce(null)
    expect(await a.request('reportAttachedCursorPosition', report)).toEqual({ accepted: false })
    expect(f.child.write).toHaveBeenCalledTimes(1)
  } finally {
    parser.dispose()
    await f.close()
  }
})

it('drops a queued adapter cursor report when the same ID now names a successor physical session', async () => {
  const f = fixture()
  try {
    const a = f.hello('A', 'control')
    f.hello('A', 'stream')
    const incarnationId = await f.attach(a)
    const bound = f.attachments.boundSnapshotReader('pane', incarnationId, a.socket)!
    const report = {
      sessionId: 'pane',
      incarnationId,
      attachmentId: bound.attachmentId,
      row: 3,
      col: 2
    }
    const adapter = new DaemonPtyAdapter({
      socketPath: 'unused',
      tokenPath: 'unused',
      protocolVersion: 55
    })
    const { client } = adapter as unknown as {
      client: {
        request(type: string, payload: unknown): Promise<unknown>
        notify(type: string, payload: BoundCursorPositionReport): boolean
      }
    }
    const request = vi
      .spyOn(client, 'request')
      .mockImplementation((type, payload) => a.request(type, payload))
    const notify = vi.spyOn(client, 'notify').mockReturnValue(true)
    const frame = await adapter.getAttachedLiveScreen('pane', incarnationId)
    expect(frame?.reportCursorPosition).toBeTypeOf('function')
    frame?.reportCursorPosition?.(report.row, report.col)
    expect(notify).toHaveBeenCalledExactlyOnceWith('reportAttachedCursorPosition', report)
    request.mockResolvedValueOnce({ frame: { attachmentId: bound.attachmentId, screen: {} } })
    expect(
      (await adapter.getAttachedLiveScreen('pane', incarnationId))?.reportCursorPosition
    ).toBeUndefined()

    f.child._simulateExit(0)
    const successor = createMockSubprocess()
    f.spawn.mockResolvedValueOnce(successor)
    const successorId = await f.attach(a)
    expect(successorId).not.toBe(incarnationId)
    const [type, payload] = notify.mock.calls[0]
    expect(await a.request(type, payload)).toEqual({ accepted: false })
    expect(f.child.write).not.toHaveBeenCalled()
    expect(successor.write).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

describe('daemon-local attached snapshot eligibility', () => {
  it('keeps one attachment and restores the primary snapshot via the real stable-pane remount path', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      const mainStream = f.hello('A', 'stream')
      const id = await f.attach(a)
      const original = f.attachments.boundSnapshotReader('pane', id, a.socket)
      expect(original).not.toBeNull()
      f.child._simulateData('surviving terminal')
      expect(await readLiveScreen(a, id, original?.attachmentId)).toMatchObject({
        frame: {
          attachmentId: original?.attachmentId,
          screen: { data: expect.stringContaining('surviving terminal') }
        }
      })

      const adapter = new DaemonPtyAdapter({
        socketPath: 'unused',
        tokenPath: 'unused',
        protocolVersion: 55
      })
      // Production provider and desktop reattach helper; replace only their OS transport with Wire.
      const mockedTransport = adapter as unknown as {
        ensureConnected: () => Promise<void>
        client: { request: (type: string, payload: unknown) => Promise<unknown> }
      }
      vi.spyOn(mockedTransport, 'ensureConnected').mockResolvedValue(undefined)
      const rpc = vi
        .spyOn(mockedTransport.client, 'request')
        .mockImplementation((type, payload) => a.request(type, payload))
      f.host.pauseProducer('pane')
      const restore = await attemptStablePaneAttach({
        provider: adapter,
        runtime: undefined,
        spawnOptions: { cols: 80, rows: 24 },
        owner: { ptyId: 'pane', tabId: 'tab', leafId: 'leaf', runtimeIncarnationId: id }
      })
      expect(rpc).toHaveBeenCalledWith(
        'createOrAttach',
        expect.objectContaining({
          attachOnly: true,
          stableRestoreIncarnationId: id
        })
      )
      expect(restore).toMatchObject({
        attached: {
          result: {
            id: 'pane',
            incarnationId: id,
            isReattach: true,
            pid: f.child.pid,
            snapshot: expect.stringContaining('surviving terminal')
          }
        }
      })
      expect(f.child.resume).toHaveBeenCalledOnce()
      expect(original?.isCurrent()).toBe(true)
      f.child._simulateData(' plus new output')
      await vi.waitFor(() =>
        expect(mainStream.events).toContainEqual(
          expect.objectContaining({
            event: 'data',
            sessionId: 'pane',
            payload: expect.objectContaining({ data: expect.stringContaining('plus new output') })
          })
        )
      )
      await a.request('write', { sessionId: 'pane', data: 'primary input' })
      expect(f.child.write).toHaveBeenCalledExactlyOnceWith('primary input')
      expect(await readLiveScreen(a, id, original?.attachmentId)).toMatchObject({
        frame: {
          attachmentId: original?.attachmentId,
          screen: { data: expect.stringContaining('plus new output') }
        }
      })
      expect(f.spawn).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })

  it('never reuses a grant for a different or replaced pair, or without authoritative stable restore', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      f.hello('A', 'stream')
      const id = await f.attach(a)
      const first = f.attachments.boundSnapshotReader('pane', id, a.socket)
      expect(first).not.toBeNull()
      await f.attach(a, true)
      expect(first?.isCurrent()).toBe(false)
      const second = f.attachments.boundSnapshotReader('pane', id, a.socket)
      const b = f.hello('B', 'control')
      f.hello('B', 'stream')
      await stableAttach(b, id)
      expect(second?.isCurrent()).toBe(false)
      expect(await readLiveScreen(b, id, second?.attachmentId)).toEqual({ frame: null })
      const third = f.attachments.boundSnapshotReader('pane', id, b.socket)
      expect(third).not.toBeNull()
      f.hello('B', 'stream')
      await stableAttach(b, id)
      expect(third?.isCurrent()).toBe(false)
      expect(await readLiveScreen(b, id, third?.attachmentId)).toEqual({ frame: null })
      const fourth = f.attachments.boundSnapshotReader('pane', id, b.socket)
      expect(fourth).not.toBeNull()
      // A non-attach-only request must keep its original rotation semantics even if this flag appears.
      await b.request('createOrAttach', {
        sessionId: 'pane',
        cols: 80,
        rows: 24,
        attachOnly: false,
        stableRestoreIncarnationId: id
      })
      expect(fourth?.isCurrent()).toBe(false)
      expect(await readLiveScreen(b, id, fourth?.attachmentId)).toEqual({ frame: null })
      expect(f.spawn).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })

  it('does not attach a replacement process when the stable restore has stale incarnation evidence', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      f.hello('A', 'stream')
      const old = await f.attach(a)
      const oldReader = f.attachments.boundSnapshotReader('pane', old, a.socket)
      f.child._simulateExit(0)
      f.spawn.mockResolvedValueOnce(createMockSubprocess())
      const current = await f.attach(a)
      expect(current).not.toBe(old)
      const reader = f.attachments.boundSnapshotReader('pane', current, a.socket)
      await expect(stableAttach(a, old)).rejects.toThrow('Attach canceled')
      expect(oldReader?.isCurrent()).toBe(false)
      expect(reader?.isCurrent()).toBe(true)
      expect(f.spawn).toHaveBeenCalledTimes(2)
    } finally {
      await f.close()
    }
  })

  it('cancellation during the reattach snapshot leaves the original stream and grant untouched', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      f.hello('A', 'stream')
      const id = await f.attach(a)
      const reader = f.attachments.boundSnapshotReader('pane', id, a.socket)
      const serialize = Session.prototype.getSnapshot
      let cancellation: Promise<unknown> | undefined
      vi.spyOn(Session.prototype, 'getSnapshot').mockImplementationOnce(function (
        this: Session,
        opts
      ) {
        cancellation = a.request('cancelCreateOrAttach', { sessionId: 'pane' })
        return serialize.call(this, opts)
      })
      await expect(stableAttach(a, id)).rejects.toThrow('Attach canceled')
      await expect(cancellation).resolves.toEqual({ canceled: true })
      expect(reader?.isCurrent()).toBe(true)
      expect(f.spawn).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })

  it('issues only to the actual attached pair and retires its reader on a genuine same-process reattach', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      f.hello('A', 'stream')
      const b = f.hello('B', 'control')
      f.hello('B', 'stream')
      const id = await f.attach(a)
      const reader = f.attachments.boundSnapshotReader('pane', id, a.socket)
      f.child._simulateData('same live terminal')
      const result = await reader?.read()
      expect(result?.incarnationId).toBe(id)
      expect(result?.snapshot.snapshotAnsi).toContain('same live terminal')
      expect(f.attachments.boundSnapshotReader('pane', 'wrong', a.socket)).toBeNull()
      expect(f.attachments.boundSnapshotReader('pane', id, b.socket)).toBeNull()
      expect(await f.attach(b, true)).toBe(id)
      expect(await reader?.read()).toBeNull()
      const successor = f.attachments.boundSnapshotReader('pane', id, b.socket)
      expect(await successor?.read()).toMatchObject({ incarnationId: id })
      // The host is authoritative even before the next admission updates the routing map.
      await f.host.createOrAttach({
        sessionId: 'pane',
        cols: 80,
        rows: 24,
        attachOnly: true,
        streamClient: { onData() {}, onExit() {} }
      })
      expect(await successor?.read()).toBeNull()
      expect(f.spawn).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })

  it('never transfers a reader across stream/control replacement; legacy v55 reads still work', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      f.hello('A', 'stream')
      const id = await f.attach(a)
      const reader = f.attachments.boundSnapshotReader('pane', id, a.socket)
      const release = Promise.withResolvers<void>()
      const wait = vi
        .spyOn(Session.prototype, 'settleShellOwnershipConfirmation')
        .mockReturnValueOnce(release.promise)
      const read = reader?.read()
      expect(wait).toHaveBeenCalledOnce()
      f.hello('A', 'stream')
      release.resolve()
      expect(await read).toBeNull()
      expect(f.attachments.boundSnapshotReader('pane', id, a.socket)).toBeNull()
      expect(await a.request('getSnapshot', { sessionId: 'pane' })).toMatchObject({
        snapshot: { cols: 80 }
      })
      expect(await f.attach(a, true)).toBe(id)
      const second = f.attachments.boundSnapshotReader('pane', id, a.socket)
      expect(second?.isCurrent()).toBe(true)
      const b = f.hello('A', 'control')
      f.hello('A', 'stream')
      expect(await second?.read()).toBeNull()
      expect(f.attachments.boundSnapshotReader('pane', id, b.socket)).toBeNull()
      expect(await b.request('getSnapshot', { sessionId: 'pane' })).toMatchObject({
        snapshot: { cols: 80 }
      })
      expect(await f.attach(b, true)).toBe(id)
      const third = f.attachments.boundSnapshotReader('pane', id, b.socket)
      expect((await third?.read())?.incarnationId).toBe(id)
      f.child._simulateExit(0)
      expect(await third?.read()).toBeNull()
      expect(f.spawn).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })

  it('does not issue a strict reader if the pair changes while an ordinary attach finishes', async () => {
    const f = fixture()
    try {
      const a = f.hello('A', 'control')
      f.hello('A', 'stream')
      const original = f.host.createOrAttach.bind(f.host)
      vi.spyOn(f.host, 'createOrAttach').mockImplementationOnce(async (opts) => {
        const result = await original(opts)
        f.hello('A', 'stream')
        return result
      })
      const id = await f.attach(a)
      expect(f.attachments.boundSnapshotReader('pane', id, a.socket)).toBeNull()
      expect(await f.attach(a, true)).toBe(id)
      const current = f.attachments.boundSnapshotReader('pane', id, a.socket)
      expect(current?.isCurrent()).toBe(true)
      const serialize = Session.prototype.getSnapshot
      vi.spyOn(Session.prototype, 'getSnapshot').mockImplementationOnce(function (
        this: Session,
        opts
      ) {
        const result = serialize.call(this, opts)
        f.hello('A', 'stream')
        return result
      })
      expect(await current?.read()).toBeNull()
      expect(f.spawn).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })
})

it('admits companion keys only for the exact bound parser/grant and refuses unsupported or stale modes', async () => {
  const f = fixture()
  try {
    const a = f.hello('companion-owner', 'control')
    const stream = f.hello('companion-owner', 'stream')
    const other = f.hello('not-owner', 'control')
    f.hello('not-owner', 'stream')
    expect([a.keyboardCompanionVersion, stream.keyboardCompanionVersion]).toEqual([1, 1])
    const incarnationId = await f.attach(a)
    const request = { sessionId: 'pane', incarnationId }
    f.child._simulateData('\x1b[?1049h\x1b[?1h\x1b=live alternate')
    const first = (await a.request('getAttachedCompanionFrame', request)) as {
      attachmentId: string
      frame: TerminalCompanionFrame
    }
    expect(first.frame).toMatchObject({
      data: expect.stringContaining('live alternate'),
      keyboard: { applicationCursor: true, applicationKeypad: true },
      sequence: expect.any(Number),
      cols: 80,
      rows: 24
    })
    const key = { ...request, attachmentId: first.attachmentId, frame: first.frame, data: '\x1bOA' }
    const send = (wire: Wire, payload = key, notAfterMs = Date.now() + 1_000) =>
      wire.request('writeAttachedCompanionKey', { ...payload, notAfterMs })
    expect(await send(other)).toEqual({ accepted: false })
    expect(await send(a, { ...key, attachmentId: 'fake' })).toEqual({ accepted: false })
    expect(await send(a, { ...key, data: '\x1b[200~not a key\x1b[201~' })).toEqual({
      accepted: false
    })
    expect(await send(a, key, Date.now() + 20_000)).toEqual({ accepted: false })
    f.child._simulateData('ordinary echo advances output')
    expect(await send(a)).toEqual({ accepted: true })
    f.child._simulateData('\x1b[?1l')
    expect(await send(a)).toEqual({ accepted: false })
    const next = (await a.request('getAttachedCompanionFrame', {
      ...request,
      attachmentId: first.attachmentId
    })) as typeof first
    expect(next.frame.keyboard?.applicationCursor).toBe(false)
    expect(await send(a, { ...key, data: '\x1b[A', frame: next.frame })).toEqual({ accepted: true })
    f.child._simulateData('\x1b[>1u')
    expect(await a.request('getAttachedCompanionFrame', request)).toMatchObject({
      frame: { keyboard: null }
    })
    expect(await send(a, { ...key, frame: next.frame })).toEqual({ accepted: false })
    await f.attach(a, true)
    expect(
      await a.request('getAttachedCompanionFrame', { ...request, attachmentId: first.attachmentId })
    ).toBeNull()
    expect(await send(a)).toEqual({ accepted: false })
    expect(f.child.write.mock.calls).toEqual([['\x1bOA'], ['\x1b[A']])
  } finally {
    await f.close()
  }
})

it('never writes an admitted companion request whose deadline elapsed during the parser await', async () => {
  const f = fixture()
  try {
    const a = f.hello('companion-owner', 'control')
    f.hello('companion-owner', 'stream')
    const incarnationId = await f.attach(a)
    const request = { sessionId: 'pane', incarnationId }
    const captured = (await a.request('getAttachedCompanionFrame', request)) as {
      attachmentId: string
      frame: TerminalCompanionFrame
    }
    const session = (f.host as unknown as { sessions: Map<string, Session> }).sessions.get('pane')!
    const original = await session.captureCompanionBoundary()
    let finish!: (boundary: typeof original) => void
    let sent!: () => void
    const began = new Promise<void>((resolve) => {
      sent = resolve
    })
    vi.spyOn(session, 'captureCompanionBoundary').mockImplementationOnce(() => {
      sent()
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const now = Date.now()
    const time = vi.spyOn(Date, 'now').mockReturnValue(now)
    const pending = a.request('writeAttachedCompanionKey', {
      ...request,
      ...captured,
      data: 'k',
      notAfterMs: now + 100
    })
    await began
    time.mockReturnValue(now + 101)
    finish(original)
    expect(await pending).toEqual({ accepted: false })
    expect(f.child.write).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})
