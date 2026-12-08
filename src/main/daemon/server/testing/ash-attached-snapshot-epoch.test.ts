import '../../pty-subprocess/testing/mock-descendant-sweep'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockSubprocess } from '../../providers/adapter/testing/daemon-pty-adapter-test-harness'
import { Session } from '../../sessions/session'
import type { DaemonClientConnections } from '../daemon-client-connections'
import type { DaemonSessionAttachments } from '../daemon-session-attachments'
import { DaemonServer } from '../daemon-server'
import { DaemonEndpointLifecycle } from '../../endpoint/publication/daemon-endpoint-lifecycle'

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
    const reply: { id?: string; ok?: boolean; payload?: unknown; error?: string } =
      JSON.parse(bytes)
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

describe('daemon-local attached snapshot eligibility', () => {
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
