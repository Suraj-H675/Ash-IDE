import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalSessionOwnerUnverifiedError } from '../../../protocol/daemon-errors'
import { DaemonClient } from '../../../transport/client/daemon-client'
import { DaemonPtyAdapter } from '../daemon-pty-adapter'

function createPayloads(requestSpy: { mock: { calls: unknown[][] } }): unknown[] {
  return requestSpy.mock.calls.filter(([type]) => type === 'createOrAttach').map(([, p]) => p)
}

const CLAIM = {
  claim: {
    digestVersion: 1 as const,
    keyId: 'key',
    identityDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    worktreeScopeDigest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    agent: 'codex' as const
  },
  surface: {
    worktreeId: 'worktree',
    tabId: 'tab',
    leafId: '11111111-1111-4111-8111-111111111111',
    terminalHandle: 'term_intent_claim'
  }
}

describe('daemon spawn intent wire', () => {
  it('never forwards interactive for a claimed resume, which an older daemon would not gate', async () => {
    const ensureConnectedSpy = vi
      .spyOn(DaemonClient.prototype, 'ensureConnected')
      .mockResolvedValue()
    const requestSpy = vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({
      isNew: true,
      pid: null,
      shellState: 'unsupported',
      snapshot: null
    })
    const adapter = new DaemonPtyAdapter({
      socketPath: '/tmp/orca-intent-claim.sock',
      tokenPath: '/tmp/orca-intent-claim.token'
    })
    try {
      await adapter
        .spawn({
          sessionId: 'claimed',
          cols: 80,
          rows: 24,
          spawnIntent: 'interactive',
          agentSessionEnsure: CLAIM
        })
        .catch(() => {})
      await adapter.spawn({ sessionId: 'shell', cols: 80, rows: 24, spawnIntent: 'interactive' })
      const [claimed, shell] = createPayloads(requestSpy)
      expect(claimed).toHaveProperty('spawnIntent', 'automatic-restore')
      expect(shell).toHaveProperty('spawnIntent', 'interactive')
    } finally {
      adapter.dispose()
      requestSpy.mockRestore()
      ensureConnectedSpy.mockRestore()
    }
  })
})

describe('daemon attach-only ownership', () => {
  const session = { sessionId: 'saved', cols: 80, rows: 24 }
  const attach = {
    ...session,
    attachOnly: true,
    expectedIncarnationIsAuthoritative: true,
    expectedIncarnationId: 'live'
  }
  class TestAdapter extends DaemonPtyAdapter {
    get transport() {
      return this.client
    }

    historyGate?: Promise<void>
    protected override async withHistorySpawnLock<T>(
      sessionId: string,
      operation: () => Promise<T>
    ): Promise<T> {
      if (this.historyGate) {
        await this.historyGate
      }
      return super.withHistorySpawnLock(sessionId, operation)
    }
  }
  let adapter: TestAdapter
  function connect(protocolVersion?: number) {
    adapter = new TestAdapter({
      protocolVersion,
      socketPath: '/tmp/unused-attach.sock',
      tokenPath: '/tmp/unused-attach.token'
    })
    vi.spyOn(adapter.transport, 'ensureConnected').mockResolvedValue()
    vi.spyOn(adapter.transport, 'isConnected').mockReturnValue(true)
    vi.spyOn(adapter.transport, 'captureConnectedPair').mockImplementation(() => () => true)
    return vi.spyOn(adapter.transport, 'request').mockResolvedValue({
      isNew: false,
      incarnationId: 'live',
      pid: null,
      shellState: 'unsupported',
      snapshot: null
    })
  }

  afterEach(() => {
    adapter?.dispose()
    vi.restoreAllMocks()
  })

  it('refuses a hard owner instead of creating and killing on v30, preserving the live input route', async () => {
    const request = connect(30)
    await adapter.spawn({ ...attach, expectedIncarnationIsAuthoritative: false })
    expect(createPayloads(request)[0]).not.toHaveProperty('attachOnly')
    const endpoint = adapter.captureDesktopInputEpoch(session.sessionId, 'live')
    expect(endpoint?.isCurrent()).toBe(true)
    request.mockClear().mockResolvedValueOnce({ isNew: true })

    await expect(adapter.spawn(attach)).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
    expect(request).not.toHaveBeenCalled()
    expect(endpoint?.isCurrent()).toBe(true)
  })

  it.each([
    { sessionId: undefined },
    { sessionId: '' },
    { expectedIncarnationId: undefined },
    { expectedIncarnationId: '' },
    { expectedIncarnationId: 'a'.repeat(129) }
  ])('rejects an incomplete hard binding before sending a request (#%#)', async (missing) => {
    const request = connect()
    await expect(adapter.spawn({ ...attach, ...missing })).rejects.toBeInstanceOf(
      TerminalSessionOwnerUnverifiedError
    )
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps the owner and drops launch data on a supported attach', async () => {
    const request = connect()
    await expect(adapter.spawn({ ...attach, command: 'must-not-run' })).resolves.toMatchObject({
      id: session.sessionId,
      isReattach: true,
      incarnationId: 'live'
    })
    const [payload] = createPayloads(request)
    expect(payload).toMatchObject({ attachOnly: true, stableRestoreIncarnationId: 'live' })
    expect(payload).toHaveProperty('command', undefined)
  })

  it('keeps the admitted owner across the async spawn lock', async () => {
    const request = connect()
    // A daemon with no history path otherwise acquires the lock synchronously.
    let release!: () => void
    adapter.historyGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const mutable = { ...attach }
    const pending = adapter.spawn(mutable)
    mutable.expectedIncarnationId = 'successor'
    mutable.attachOnly = false
    release()
    await pending
    expect(createPayloads(request)).toMatchObject([
      { attachOnly: true, stableRestoreIncarnationId: 'live' }
    ])
  })

  const passive = { ...attach, passiveRestore: true }

  it('does not send a passive attach to an old daemon, even at the same protocol number', async () => {
    const request = connect()
    await expect(adapter.spawn(passive)).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
    expect(request).not.toHaveBeenCalled()
  })

  it('never falls back to create or kill if the saved process changes', async () => {
    const request = connect()
    adapter.transport.supportsPassiveRestore = true
    request.mockResolvedValueOnce({ isNew: false, incarnationId: 'successor' })
    await expect(adapter.spawn(passive)).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]?.slice(0, 2)).toEqual([
      'restoreSavedAgent',
      { ...session, incarnationId: 'live' }
    ])
  })

  it('rejects a retired pair before the passive attach reaches the wire', async () => {
    const request = connect()
    adapter.transport.supportsPassiveRestore = true
    let current = true
    vi.mocked(adapter.transport.captureConnectedPair).mockReturnValue(() => current)
    adapter.historyGate = Promise.resolve()
    const pending = adapter.spawn(passive)
    current = false
    await expect(pending).rejects.toBeInstanceOf(TerminalSessionOwnerUnverifiedError)
    expect(request).not.toHaveBeenCalled()
  })
})
