import { beforeEach, expect, it, vi } from 'vitest'
import { registerProviderNativeSkillDiscoveryHandler } from './skills'
import { setTrustedUIRendererWebContentsId } from './ui'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  trustedSender: { id: 37 },
  secondarySender: { id: 38 },
  live: new Map<number, unknown>(),
  resolve: vi.fn(async () => ({
    kind: 'native-host' as const,
    cwd: '/disposable/workspace',
    sourceKinds: ['repo'] as const
  })),
  discover: vi.fn(async () => ({ skills: [], sources: [], scannedAt: 123 })),
  rootOverrides: vi.fn(async () => ({})),
  stoppedWslGate: vi.fn(async (run: () => Promise<unknown>) => run())
}))

vi.mock('electron', () => ({
  webContents: { fromId: (id: number) => mocks.live.get(id) },
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, listener)
    }
  }
}))
vi.mock('../skills/skill-discovery-target', () => ({
  resolveSkillDiscoveryTarget: mocks.resolve,
  discoverSkillsOnTarget: mocks.discover
}))
vi.mock('../skills/skill-discovery-stopped-wsl-roots', () => ({
  unavailableWhileWslDistroStopped: mocks.stoppedWslGate
}))

beforeEach(() => {
  mocks.handlers.clear()
  mocks.live.clear()
  setTrustedUIRendererWebContentsId(37)
  for (const sender of [mocks.trustedSender, mocks.secondarySender]) {
    Object.assign(sender, {
      mainFrame: { detached: false },
      isDestroyed: () => false,
      getType: () => 'window'
    })
    mocks.live.set(sender.id, sender)
  }
  vi.clearAllMocks()
})

it('registers only trusted provider-native discovery and retains provider roots and passive WSL protection', async () => {
  const repos = [{ id: 'repo', path: '/disposable/workspace' }]
  const store = { getRepos: () => repos }
  const overrides = { codex: ['/disposable/managed-codex'] }
  mocks.rootOverrides.mockResolvedValueOnce(overrides)
  const runtime = { resolveSkillDiscoveryProviderRoots: mocks.rootOverrides }

  registerProviderNativeSkillDiscoveryHandler(store as never, runtime as never)

  expect([...mocks.handlers.keys()]).toEqual(['skills:discover'])
  const handler = mocks.handlers.get('skills:discover')!
  const target = { cwd: '/disposable/workspace', sourceKinds: ['repo'], refresh: true }
  const event = (sender: typeof mocks.trustedSender) => ({
    sender,
    senderFrame: Reflect.get(sender, 'mainFrame')
  })
  const response = await handler(event(mocks.trustedSender), target)
  expect(response).toEqual({ skills: [], sources: [], scannedAt: 123 })
  expect(mocks.resolve).toHaveBeenCalledWith(target, { refuseStoppedWslDistro: true })
  expect(mocks.stoppedWslGate).toHaveBeenCalledOnce()
  expect(mocks.rootOverrides).toHaveBeenCalledWith({
    kind: 'native-host',
    cwd: '/disposable/workspace',
    sourceKinds: ['repo']
  })
  expect(mocks.discover).toHaveBeenCalledWith(
    { kind: 'native-host', cwd: '/disposable/workspace', sourceKinds: ['repo'] },
    repos,
    { providerRootOverrides: overrides, refresh: true }
  )

  expect(() => handler(event({ ...mocks.trustedSender, id: 100 }), target)).toThrow(
    'Unauthorized skill IPC sender'
  )
  expect(mocks.discover).toHaveBeenCalledOnce()

  await expect(
    handler(event(mocks.trustedSender), { sourceKinds: ['unsupported-kind'] })
  ).rejects.toThrow()
  expect(mocks.discover).toHaveBeenCalledOnce()
  expect(() => handler(event(mocks.secondarySender), target)).toThrow(
    'Unauthorized skill IPC sender'
  )
  expect(() =>
    handler({ sender: mocks.secondarySender, senderFrame: { detached: false } }, target)
  ).toThrow('Unauthorized skill IPC sender')
  expect(() => handler(event({ ...mocks.secondarySender }), target)).toThrow(
    'Unauthorized skill IPC sender'
  )
  setTrustedUIRendererWebContentsId(null)
  expect(() => handler(event(mocks.secondarySender), target)).toThrow(
    'Unauthorized skill IPC sender'
  )
  expect(mocks.discover).toHaveBeenCalledOnce()
})
