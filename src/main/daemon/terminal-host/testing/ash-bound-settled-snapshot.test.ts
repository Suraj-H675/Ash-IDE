import '../../pty-subprocess/testing/mock-descendant-sweep'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockSubprocess } from '../../providers/adapter/testing/daemon-pty-adapter-test-harness'
import { Session } from '../../sessions/session'
import { TerminalHost } from '../terminal-host'

const options = {
  sessionId: 'pane',
  cols: 80,
  rows: 24,
  streamClient: { onData() {}, onExit() {} }
}

afterEach(() => vi.restoreAllMocks())

describe('settled snapshots belong to one live daemon session', () => {
  it('returns the real source generation only for the matching live unseeded owner', async () => {
    const handle = createMockSubprocess()
    const spawn = vi.fn(async () => handle)
    const host = new TerminalHost({ spawnSubprocess: spawn })
    try {
      const created = await host.createOrAttach(options)
      const id = created.incarnationId
      if (!id) {
        throw new Error('expected source-issued incarnation')
      }
      const settle = vi.spyOn(Session.prototype, 'settleShellOwnershipConfirmation')
      const read = (expectedIncarnationId: string) =>
        host.observeBoundSettledSnapshot(options.sessionId, expectedIncarnationId)
      await expect(read('not-the-source')).resolves.toBeNull()
      await expect(read('')).resolves.toBeNull()
      expect(settle).not.toHaveBeenCalled()
      handle._simulateData('current content')
      const result = await read(id)
      expect(result?.incarnationId).toBe(id)
      expect(result?.snapshot.snapshotAnsi).toContain('current content')
      handle._simulateExit(0)
      await expect(read(id)).resolves.toBeNull()
      expect(spawn).toHaveBeenCalledOnce()
    } finally {
      await host.dispose()
    }
  })

  it('does not label imported history as belonging to a new process', async () => {
    const host = new TerminalHost({ spawnSubprocess: async () => createMockSubprocess() })
    try {
      const created = await host.createOrAttach({ ...options, historySeedChunks: ['old history'] })
      if (!created.incarnationId) {
        throw new Error('expected source-issued incarnation')
      }
      const read = vi.spyOn(Session.prototype, 'getSnapshot')
      await expect(
        host.observeBoundSettledSnapshot(options.sessionId, created.incarnationId)
      ).resolves.toBeNull()
      expect(read).not.toHaveBeenCalled()
      expect((await host.getSettledSnapshot(options.sessionId))?.snapshotAnsi).toContain(
        'old history'
      )
    } finally {
      await host.dispose()
    }
  })

  it('discards a snapshot when its source exits during serialization', async () => {
    const child = createMockSubprocess()
    const host = new TerminalHost({ spawnSubprocess: async () => child })
    try {
      await host.createOrAttach(options)
      const serialize = Session.prototype.getSnapshot
      const read = vi.spyOn(Session.prototype, 'getSnapshot').mockImplementationOnce(function (
        this: Session,
        opts
      ) {
        const snapshot = serialize.call(this, opts)
        expect(snapshot).not.toBeNull()
        child._simulateExit(0)
        return snapshot
      })
      await expect(host.getSettledSnapshot(options.sessionId)).resolves.toBeNull()
      expect(read).toHaveBeenCalledOnce()
    } finally {
      await host.dispose()
    }
  })

  it('never serializes the old or replacement session after a deferred ownership check', async () => {
    const prior = createMockSubprocess()
    const next = createMockSubprocess()
    const spawn = vi.fn().mockResolvedValueOnce(prior).mockResolvedValueOnce(next)
    const host = new TerminalHost({ spawnSubprocess: spawn })
    const pending = Promise.withResolvers<void>()
    try {
      await host.createOrAttach(options)
      const settle = vi
        .spyOn(Session.prototype, 'settleShellOwnershipConfirmation')
        .mockReturnValueOnce(pending.promise)
      const serialize = vi.spyOn(Session.prototype, 'getSnapshot')
      const reading = host.getSettledSnapshot(options.sessionId)
      expect(settle).toHaveBeenCalledOnce()
      prior._simulateExit(0)
      await host.createOrAttach(options)
      serialize.mockClear()
      pending.resolve()
      await expect(reading).resolves.toBeNull()
      expect(serialize).not.toHaveBeenCalled()
      expect(spawn).toHaveBeenCalledTimes(2)
    } finally {
      pending.resolve()
      await host.dispose()
    }
  })
})
