import '../../orca-runtime-tests/orca-runtime-test-lifecycle.spec'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parsePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import type { RuntimeNotifier } from '../../runtime-notifier-contract'
import { RpcDispatcher } from '../../rpc/dispatcher'
import { TERMINAL_QUERY_METHODS } from '../../rpc/methods/terminal/terminal-query-methods'
import type { RpcResponse } from '../../rpc/core'
import type { RpcMessageContext } from '../../rpc/transport'
import { readRuntimeMetadata } from '../../rpc/server/runtime-metadata'
import { OrcaRuntimeRpcServer } from '../../rpc/server/runtime-rpc'
import { electronMocks } from '../../orca-runtime-test-mocks/setup.spec'
import {
  createRuntime,
  TEST_WORKTREE_ID
} from '../../orca-runtime-tests/orca-runtime-test-fixtures.spec'
import { createMobileCreateTestNotifier } from '../../orca-runtime-tests/orca-runtime-test-scenario-builders.spec'

const PTY_ID = 'pty-startup-title'
const INCARNATION = 'inc-startup-title'

async function createPendingPane() {
  electronMocks.BrowserWindow.fromId.mockReturnValue({ isDestroyed: () => false })
  const runtime = createRuntime()
  runtime.attachWindow(1)
  runtime.syncWindowGraph(1, { tabs: [], leaves: [] })
  const spawn = vi.fn(async () => ({ id: PTY_ID, incarnationId: INCARNATION }))
  runtime.setPtyController({
    spawn,
    write: () => true,
    kill: () => true,
    getForegroundProcess: async () => null,
    listProcesses: async () => []
  })
  const setPaneTitle = vi.fn(() => true)
  const revealTerminalSession = vi.fn<NonNullable<RuntimeNotifier['revealTerminalSession']>>(
    async (_worktreeId, opts) => ({ tabId: opts.tabId ?? '' })
  )
  runtime.setNotifier({
    ...createMobileCreateTestNotifier(vi.fn()),
    setPaneTitle,
    revealTerminalSession
  })
  const created = await runtime.createTerminal(`id:${TEST_WORKTREE_ID}`, { focus: true })
  const pane = parsePaneKey(created.paneKey ?? '')
  if (!pane) {
    throw new Error('Expected the create reply to identify the eventual pane')
  }
  const publish = (ptyId: string | null = PTY_ID) =>
    runtime.syncWindowGraph(1, {
      tabs: [
        {
          tabId: pane.tabId,
          worktreeId: TEST_WORKTREE_ID,
          title: 'Terminal',
          activeLeafId: pane.leafId,
          layout: null
        }
      ],
      leaves: [
        {
          tabId: pane.tabId,
          leafId: pane.leafId,
          worktreeId: TEST_WORKTREE_ID,
          paneRuntimeId: 1,
          ptyId,
          paneTitle: null
        }
      ]
    })
  return { runtime, created, pane, spawn, setPaneTitle, revealTerminalSession, publish }
}

it('can name the same pane after terminal create acknowledges reveal but before the graph adopts it', async () => {
  const f = await createPendingPane()
  expect(f.created).toMatchObject({ ptyId: PTY_ID, incarnationId: INCARNATION, surface: 'visible' })
  expect(f.revealTerminalSession).toHaveBeenCalledOnce()
  const settled = expect(f.runtime.setPaneTitle(f.created.handle, '  Runner  ')).resolves.toEqual({
    handle: f.created.handle,
    tabId: f.pane.tabId,
    leafId: f.pane.leafId,
    title: 'Runner'
  })
  expect(f.setPaneTitle).not.toHaveBeenCalled()
  f.publish(null)
  expect(f.setPaneTitle).not.toHaveBeenCalled()
  f.publish()
  await settled
  expect(f.setPaneTitle).toHaveBeenCalledExactlyOnceWith(f.pane.tabId, f.pane.leafId, 'Runner')
  expect(f.spawn).toHaveBeenCalledOnce()
})

it('never names an unrelated PTY that appears in the expected pane', async () => {
  const f = await createPendingPane()
  const settled = expect(f.runtime.setPaneTitle(f.created.handle, 'Wrong')).rejects.toThrow(
    'terminal_handle_stale'
  )
  f.publish('pty-other')
  await settled
  f.publish()
  expect(f.setPaneTitle).not.toHaveBeenCalled()
})

it('never names a replacement incarnation even if the original pane and PTY ID are reused', async () => {
  const f = await createPendingPane()
  const settled = expect(f.runtime.setPaneTitle(f.created.handle, 'Wrong')).rejects.toThrow(
    'terminal_handle_stale'
  )
  f.runtime.registerPty(PTY_ID, TEST_WORKTREE_ID, null, {
    tabId: f.pane.tabId,
    leafId: f.pane.leafId,
    incarnationId: 'inc-replacement',
    terminalHandle: 'term_replacement'
  })
  f.publish()
  await settled
  expect(f.setPaneTitle).not.toHaveBeenCalled()
})

it('does not leave behind a title write when the request is canceled', async () => {
  const f = await createPendingPane()
  const abort = new AbortController()
  const settled = expect(
    f.runtime.setPaneTitle(f.created.handle, 'Wrong', abort.signal)
  ).rejects.toThrow('request_aborted')
  abort.abort()
  await settled
  f.publish()
  expect(f.setPaneTitle).not.toHaveBeenCalled()
})

it('does not write after the RPC client disconnects at the pane publication boundary', async () => {
  const f = await createPendingPane()
  const abort = new AbortController()
  const admission = Promise.withResolvers<void>()
  const request = new RpcDispatcher({
    runtime: f.runtime,
    methods: TERMINAL_QUERY_METHODS
  }).dispatch(
    {
      id: 'pane-title',
      authToken: 'test',
      method: 'terminal.setPaneTitle',
      params: { terminal: f.created.handle, title: 'Wrong' }
    },
    { callerScope: { kind: 'owner' }, signal: abort.signal, beforeInvoke: admission.resolve }
  )
  await admission.promise
  f.publish()
  abort.abort()
  await expect(request).resolves.toMatchObject({ ok: false, error: { code: 'request_aborted' } })
  expect(f.setPaneTitle).not.toHaveBeenCalled()
})

it('cancels a waiting title on actual local CLI socket close without writing it to the later pane', async () => {
  const f = await createPendingPane()
  const profile = mkdtempSync(join(tmpdir(), 'ash-title-socket-'))
  const entered = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  const dispatched = Promise.withResolvers<RpcResponse>()
  const setTitle = f.runtime.setPaneTitle.bind(f.runtime)
  vi.spyOn(f.runtime, 'setPaneTitle').mockImplementation((...args) => {
    const pending = setTitle(...args)
    entered.resolve()
    return pending
  })
  class ObservedLocalServer extends OrcaRuntimeRpcServer {
    protected override handleMessage(
      raw: string,
      context?: RpcMessageContext
    ): Promise<RpcResponse> {
      context?.signal.addEventListener('abort', () => disconnected.resolve(), { once: true })
      const pending = super.handleMessage(raw, context)
      dispatched.resolve(pending)
      return pending
    }
  }
  const server = new ObservedLocalServer({
    runtime: f.runtime,
    userDataPath: profile,
    methods: TERMINAL_QUERY_METHODS,
    enableWebSocket: false
  })
  let client: Socket | undefined
  try {
    await server.start()
    const metadata = readRuntimeMetadata(profile)
    const endpoint = metadata?.transports.find(
      (t) => t.kind === 'unix' || t.kind === 'named-pipe'
    )?.endpoint
    if (!metadata || !endpoint) {
      throw new Error('Expected the private local RPC listener')
    }
    client = createConnection(endpoint)
    await once(client, 'connect')
    client.write(
      `${JSON.stringify({
        id: 'local-title',
        authToken: metadata.authToken,
        method: 'terminal.setPaneTitle',
        params: { terminal: f.created.handle, title: 'Wrong' }
      })}\n`
    )
    await entered.promise
    client.destroy()
    await disconnected.promise
    f.publish()
    await expect(dispatched.promise).resolves.toMatchObject({
      ok: false,
      error: { code: 'request_aborted' }
    })
    expect(f.setPaneTitle).not.toHaveBeenCalled()
  } finally {
    client?.destroy()
    await server.stop()
    rmSync(profile, { recursive: true, force: true })
  }
})

it('does not carry the title into a replacement renderer graph epoch', async () => {
  const f = await createPendingPane()
  const settled = expect(f.runtime.setPaneTitle(f.created.handle, 'Wrong')).rejects.toThrow(
    'terminal_handle_stale'
  )
  expect(f.runtime.markRendererReloading(1)).not.toBeNull()
  f.publish()
  await settled
  expect(f.setPaneTitle).not.toHaveBeenCalled()
})

it('times out a pending title without labeling the still-live handle stale or writing later', async () => {
  const f = await createPendingPane()
  vi.useFakeTimers()
  try {
    const settled = expect(f.runtime.setPaneTitle(f.created.handle, 'Old')).rejects.toThrow(
      'its pane is not ready for a title yet'
    )
    await vi.runAllTimersAsync()
    await settled
    f.publish()
    expect(f.setPaneTitle).not.toHaveBeenCalled()
    await f.runtime.setPaneTitle(f.created.handle, 'New')
    expect(f.setPaneTitle).toHaveBeenCalledExactlyOnceWith(f.pane.tabId, f.pane.leafId, 'New')
  } finally {
    vi.useRealTimers()
  }
})
