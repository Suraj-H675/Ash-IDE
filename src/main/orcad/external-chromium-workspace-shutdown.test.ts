import { setImmediate } from 'node:timers/promises'
import { beforeEach, expect, it, vi } from 'vitest'
import type { RuntimeBrowserCommandHost } from '../runtime/browser/commands/browser-command-contracts'
import { ExternalChromiumBrowserProcess } from './external-chromium-browser-process'

const session = vi.hoisted(() => ({
  stop: vi.fn(async () => 'confirmed'),
  selectPage: vi.fn(async () => undefined),
  run: vi.fn(async (_args: string[]) => ({}))
}))
vi.mock('./external-chromium-browser-session', () => ({
  ExternalChromiumBrowserSession: class {
    start = async () => 'initial'
    stop = session.stop
    selectPage = session.selectPage
    run = session.run
  }
}))

function unused(): never {
  throw new Error('Unexpected host call')
}
function makeHost(resolveBrowserWorkspace: RuntimeBrowserCommandHost['resolveBrowserWorkspace']) {
  return {
    getRuntimeId: () => 'fixture',
    getAgentBrowserBridge: () => null,
    resolveWorkspaceSelector: unused,
    resolveBrowserWorkspace,
    resolveBrowserNetworkExecutionHost: unused,
    getBrowserHostLeaseRegistry: unused,
    getBrowserHostRequestRegistry: unused,
    getRuntimeBrowserPageRegistry: unused,
    getAuthoritativeWindow: unused,
    getAvailableAuthoritativeWindow: () => null,
    getOffscreenBrowserBackend: () => null,
    getInstalledOffscreenBrowserBackend: () => null
  } satisfies RuntimeBrowserCommandHost
}
function createBrowser() {
  return new ExternalChromiumBrowserProcess(
    '/unused',
    { executablePath: '/unused', provider: 'chromium' },
    '/unused'
  )
}
beforeEach(() => vi.clearAllMocks())

it('stops while resolving a workspace, rejecting queued work without navigating after restart', async () => {
  const entered = Promise.withResolvers<void>()
  const lookup = Promise.withResolvers<{ id: string }>()
  const resolveWorkspace = vi.fn(() => {
    entered.resolve()
    return lookup.promise
  })
  const browser = createBrowser()
  await browser.start()
  const commands = browser.createCommands(makeHost(resolveWorkspace))
  const create = () => commands.browserTabCreate({ worktree: 'test', url: 'about:blank' })
  const active = Promise.allSettled([create()])
  await entered.promise
  const queued = Promise.allSettled([create()])
  const stop = browser.stop()
  try {
    await setImmediate()
    expect(session.stop).toHaveBeenCalledOnce()
    await stop
    await expect(active).resolves.toMatchObject([
      { status: 'rejected', reason: { code: 'browser_unavailable' } }
    ])
    await expect(queued).resolves.toMatchObject([
      { status: 'rejected', reason: { code: 'browser_unavailable' } }
    ])
    expect(resolveWorkspace).toHaveBeenCalledOnce()
    await browser.start()
  } finally {
    lookup.resolve({ id: 'test' })
    await Promise.allSettled([active, queued, stop])
  }
  await setImmediate()
  expect(session.run).not.toHaveBeenCalled()
  expect(session.selectPage).not.toHaveBeenCalled()
})

it('finishes an already-dispatched tab edit before closing the session', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<Record<string, never>>()
  session.run.mockImplementationOnce(() => {
    entered.resolve()
    return finish.promise
  })
  const browser = createBrowser()
  await browser.start()
  const command = browser.createCommands(makeHost(async () => ({ id: 'test' }))).browserTabCreate({
    worktree: 'test',
    page: 'page',
    url: 'about:blank'
  })
  await entered.promise
  const stopping = browser.stop()
  try {
    await setImmediate()
    expect(session.stop).not.toHaveBeenCalled()
  } finally {
    finish.resolve({})
  }
  await expect(command).resolves.toEqual({ browserPageId: 'page' })
  await stopping
  expect(session.run).toHaveBeenCalledOnce()
  expect(session.stop).toHaveBeenCalledOnce()
})

it('does not dispatch when stop arrives after lookup has produced the workspace identity', async () => {
  const browser = createBrowser()
  await browser.start()
  const stopped = Promise.withResolvers<void>()
  const host = makeHost(async () => ({
    get id() {
      // resolveWorktreeId has passed its own signal check; stop before its caller dispatches.
      queueMicrotask(() => stopped.resolve(browser.stop()))
      return 'test'
    }
  }))
  const create = browser
    .createCommands(host)
    .browserTabCreate({ worktree: 'test', url: 'about:blank' })
  await expect(create).rejects.toMatchObject({ code: 'browser_unavailable' })
  await stopped.promise
  expect(session.run).not.toHaveBeenCalled()
  expect(session.selectPage).not.toHaveBeenCalled()
})

it('does not select a known unscoped page after its generation stopped during target resolution', async () => {
  const browser = createBrowser()
  await browser.start()
  const commands = browser.createCommands(makeHost(unused))
  await commands.browserTabCreate({ page: 'page', url: 'about:blank' })
  session.selectPage.mockClear()
  session.run.mockClear()
  const stopped = Promise.withResolvers<void>()
  let queued = false
  const navigate = commands.browserGoto({
    get page() {
      if (!queued) {
        queued = true
        queueMicrotask(() => stopped.resolve(browser.stop()))
      }
      return 'page'
    },
    url: 'about:blank'
  })
  await expect(navigate).rejects.toMatchObject({ code: 'browser_unavailable' })
  await stopped.promise
  expect(session.selectPage).not.toHaveBeenCalled()
  expect(session.run).not.toHaveBeenCalled()
})
