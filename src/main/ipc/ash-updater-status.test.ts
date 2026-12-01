import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerAshUpdaterReadOnlyHandlers } from './ash-updater-status'
import { setTrustedUIRendererWebContentsId } from './ui'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: { sender: unknown; senderFrame?: unknown }) => unknown>(),
  trustedSender: { id: 42 },
  secondarySender: { id: 43 },
  live: new Map<number, unknown>(),
  isPackaged: false,
  version: '0.0.0-ash-qa',
  windows: 2,
  localPendingWrite: false,
  census: {
    observedAtMs: 1,
    hostOwnership: { state: 'unknown', reason: 'exclusive-host-ownership-unavailable' },
    daemonGenerations: { state: 'unknown', reason: 'daemon-unavailable', lowerBound: 0 },
    windows: { state: 'known', count: 2 },
    ptys: { state: 'unknown', reason: 'daemon-unavailable', lowerBound: 0 },
    ptyOwnedAgentSessions: {
      state: 'unknown',
      reason: 'daemon-unavailable',
      lowerBound: 0
    },
    providerAgentSessions: {
      state: 'unknown',
      reason: 'provider-agent-inventory-unavailable'
    },
    browserBackends: {
      state: 'unknown',
      reason: 'browser-backend-inventory-unavailable',
      lowerBound: 0
    },
    pendingDiskWrites: {
      state: 'unknown',
      reason: 'pending-write-census-unavailable',
      lowerBound: 0
    }
  }
}))

vi.mock('electron', () => ({
  webContents: { fromId: (id: number) => fixture.live.get(id) },
  BrowserWindow: { getAllWindows: vi.fn(() => Array.from({ length: fixture.windows })) },
  ipcMain: {
    handle: vi.fn(
      (
        channel: string,
        listener: (event: { sender: unknown; senderFrame?: unknown }) => unknown
      ) => {
        fixture.handlers.set(channel, listener)
      }
    )
  },
  app: {
    get isPackaged() {
      return fixture.isPackaged
    },
    getVersion: vi.fn(() => fixture.version)
  }
}))
vi.mock('../updater/update-runtime-ash-census', () => ({
  collectAshUpdateRuntimeCensus: vi.fn(
    async (getWindowCount: () => number, getLocalPendingWriteActivity: () => boolean) => ({
      ...fixture.census,
      windows: { state: 'known', count: getWindowCount() },
      pendingDiskWrites: {
        state: 'unknown',
        reason: 'pending-write-census-unavailable',
        lowerBound: getLocalPendingWriteActivity() ? 1 : 0
      }
    })
  )
}))
beforeEach(() => {
  fixture.live.clear()
  setTrustedUIRendererWebContentsId(42)
  for (const sender of [fixture.trustedSender, fixture.secondarySender]) {
    Object.assign(sender, {
      mainFrame: { detached: false },
      isDestroyed: () => false,
      getType: () => 'window'
    })
    fixture.live.set(sender.id, sender)
  }
})
const event = (sender: typeof fixture.trustedSender) => ({
  sender,
  senderFrame: Reflect.get(sender, 'mainFrame')
})

afterEach(() => {
  fixture.handlers.clear()
  fixture.isPackaged = false
  fixture.windows = 2
  fixture.localPendingWrite = false
  vi.clearAllMocks()
})

it('exposes only trusted read-only Ash updater status and version, with truthful build modes', async () => {
  registerAshUpdaterReadOnlyHandlers({
    hasObservedPendingLocalWrite: () => fixture.localPendingWrite
  })
  expect([...fixture.handlers.keys()].sort()).toEqual([
    'updater:getPreflight',
    'updater:getStatus',
    'updater:getVersion'
  ])
  const getStatus = fixture.handlers.get('updater:getStatus')!
  const getVersion = fixture.handlers.get('updater:getVersion')!
  const getPreflight = fixture.handlers.get('updater:getPreflight')!

  expect(getStatus(event(fixture.trustedSender))).toEqual({
    state: 'unavailable',
    reason: 'source-build'
  })
  expect(getVersion(event(fixture.trustedSender))).toBe('0.0.0-ash-qa')
  await expect(getPreflight(event(fixture.trustedSender))).resolves.toMatchObject({
    decision: 'busy',
    activationAvailable: false,
    runtime: { windows: { state: 'known', count: 2 } },
    blockers: expect.arrayContaining(['candidate-not-provided', 'gui-window-active'])
  })

  fixture.isPackaged = true
  expect(getStatus(event(fixture.trustedSender))).toEqual({
    state: 'unavailable',
    reason: 'not-configured'
  })

  expect(() => getStatus(event(fixture.secondarySender))).toThrow(/Unauthorized Ash updater/)
  for (const listener of [getStatus, getVersion, getPreflight]) {
    await expect(
      Promise.resolve().then(() =>
        listener({ ...event(fixture.secondarySender), senderFrame: { detached: false } })
      )
    ).rejects.toThrow(/Unauthorized Ash updater/)

    await expect(
      Promise.resolve().then(() => listener(event({ ...fixture.trustedSender, id: 99 })))
    ).rejects.toThrow(/Unauthorized Ash updater/)
  }
  setTrustedUIRendererWebContentsId(null)
  expect(() => getStatus(event(fixture.secondarySender))).toThrow(/Unauthorized Ash updater/)
  expect(() => getVersion(event({ ...fixture.trustedSender }))).toThrow(/Unauthorized Ash updater/)
})

it('reports observed local Store persistence as busy through trusted IPC only', async () => {
  fixture.windows = 0
  fixture.localPendingWrite = true
  const store = { hasObservedPendingLocalWrite: vi.fn(() => fixture.localPendingWrite) }
  registerAshUpdaterReadOnlyHandlers(store)
  const handler = fixture.handlers.get('updater:getPreflight')!

  await expect(handler(event({ ...fixture.trustedSender, id: 1000 }))).rejects.toThrow(
    /Unauthorized Ash updater/
  )
  expect(store.hasObservedPendingLocalWrite).not.toHaveBeenCalled()

  const busy = await handler(event(fixture.trustedSender))
  expect(busy).toMatchObject({
    decision: 'busy',
    activationAvailable: false,
    runtime: {
      windows: { state: 'known', count: 0 },
      pendingDiskWrites: { state: 'unknown', lowerBound: 1 }
    },
    blockers: expect.arrayContaining([
      'pending-disk-writes-observed',
      'pending-disk-writes-unknown'
    ])
  })
  fixture.localPendingWrite = false
  const quiet = await handler(event(fixture.trustedSender))
  expect(quiet).toMatchObject({
    decision: 'defer',
    activationAvailable: false,
    runtime: { pendingDiskWrites: { state: 'unknown', lowerBound: 0 } }
  })
  expect(store.hasObservedPendingLocalWrite).toHaveBeenCalledTimes(2)
})

it('rejects missing, detached, destroyed and non-window senders even for registered IDs', () => {
  registerAshUpdaterReadOnlyHandlers({ hasObservedPendingLocalWrite: () => false })
  const status = fixture.handlers.get('updater:getStatus')!
  const sender = fixture.trustedSender
  expect(() => status({ sender })).toThrow(/Unauthorized Ash updater/)
  Object.assign(sender, { mainFrame: { detached: true } })
  expect(() => status(event(sender))).toThrow(/Unauthorized Ash updater/)
  Object.assign(sender, { mainFrame: { detached: false }, isDestroyed: () => true })
  expect(() => status(event(sender))).toThrow(/Unauthorized Ash updater/)
  Object.assign(sender, { isDestroyed: () => false, getType: () => 'webview' })
  expect(() => status(event(sender))).toThrow(/Unauthorized Ash updater/)
  Object.assign(sender, { getType: () => 'window' })
  expect(status(event(sender))).toEqual({ state: 'unavailable', reason: 'source-build' })
  setTrustedUIRendererWebContentsId(null)
  expect(() => status(event(sender))).toThrow(/Unauthorized Ash updater/)
})
