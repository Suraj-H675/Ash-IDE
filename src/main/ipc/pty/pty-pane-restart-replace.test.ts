import { describe, expect, it, vi } from 'vitest'
import { setupPtyIpcSuite } from './pty-ipc-test-harness'
import { OrcaRuntimeService } from '../../runtime/orca-runtime'
import {
  partialRuntimeStore,
  type PartialRuntimeStore
} from '../../runtime/orca-runtime-tests/runtime-store-partial-fixture'
import { registerPtyHandlers } from './register-handlers'
import { claimRuntimePaneCreate, makePaneSpawnReservationKey } from './pane/spawn-reservation'
import {
  installRestartHarness,
  leafId,
  paneKey,
  worktreeId,
  registerWithFakes,
  restartSpawnArgs,
  tabId
} from './pty-pane-owner-swap.test-fixture'

vi.mock('electron', () => import('./pty-ipc-mock-registry').then((m) => m.electronModuleMock()))
vi.mock('fs', () => import('./pty-ipc-mock-registry').then((m) => m.fsModuleMock()))
vi.mock('node-pty', () => import('./pty-ipc-mock-registry').then((m) => m.nodePtyModuleMock()))
vi.mock('node:child_process', async (importOriginal) =>
  (await import('./pty-ipc-mock-registry')).childProcessModuleMock(await importOriginal())
)
vi.mock('../../opencode/hook-service', () =>
  import('./pty-ipc-mock-registry').then((m) => m.openCodeHookServiceModuleMock())
)
vi.mock('../../mimo/hook-service', () =>
  import('./pty-ipc-mock-registry').then((m) => m.mimoHookServiceModuleMock())
)
vi.mock('../../agent-hooks/server', () =>
  import('./pty-ipc-mock-registry').then((m) => m.agentHookServerModuleMock())
)
vi.mock('../../pi/titlebar-extension-service', () =>
  import('./pty-ipc-mock-registry').then((m) => m.piTitlebarExtensionModuleMock())
)
vi.mock('../../pty/shell-startup/pwsh', () =>
  import('./pty-ipc-mock-registry').then((m) => m.pwshModuleMock())
)
vi.mock('../../wsl/filesystem/unc-path-access', async (importOriginal) =>
  (await import('./pty-ipc-mock-registry')).wslModuleMock(await importOriginal())
)
vi.mock('../../telemetry/client', () =>
  import('./pty-ipc-mock-registry').then((m) => m.telemetryClientModuleMock())
)
vi.mock('../../telemetry/classify-error', () =>
  import('./pty-ipc-mock-registry').then((m) => m.classifyErrorModuleMock())
)
vi.mock('../../cli/linux-terminal-orca-cli-shim', () =>
  import('./pty-ipc-mock-registry').then((m) => m.linuxCliShimModuleMock())
)
vi.mock('../../memory/pty-registry', () =>
  import('./pty-ipc-mock-registry').then((m) => m.ptyRegistryModuleMock())
)
vi.mock('../../agent-hooks/migration-unsupported-pty-state', () =>
  import('./pty-ipc-mock-registry').then((m) => m.migrationUnsupportedPtyModuleMock())
)
vi.mock('../../codex/configuration/homes/codex-pane-account-registry', () =>
  import('./pty-ipc-mock-registry').then((m) => m.codexPaneAccountRegistryModuleMock())
)
vi.mock('../../codex/history/index/codex-state-db-backfill-recovery', () =>
  import('./pty-ipc-mock-registry').then((m) => m.codexBackfillRecoveryModuleMock())
)

describe('pty:spawn replacing a pane owner', () => {
  const { handlers, mainWindow } = setupPtyIpcSuite()

  function passiveHarness(oldSessionAbsent = false, withRuntime = false) {
    // setupPtyIpcSuite resets the platform after each test and defaults to darwin.
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    const fakes = installRestartHarness({ oldSessionAbsent })
    const request = {
      tabId,
      leafId,
      worktreeId,
      cols: 82,
      rows: 30,
      sessionId: 'pty-old',
      agent: 'codex',
      providerSession: { key: 'session_id', id: 'saved' }
    }
    Object.assign(fakes.store.getWorkspaceSession(), {
      sleepingAgentSessionsByPaneKey: { [paneKey]: { ...request, paneKey, origin: 'quit' } }
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- Same partial session and binding store as installRestartHarness.
    const runtime = withRuntime
      ? new OrcaRuntimeService(partialRuntimeStore(fakes.store as unknown as PartialRuntimeStore))
      : null
    if (runtime) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- Same IPC fixture members as registerWithFakes, with the real runtime.
      const args = [
        mainWindow,
        runtime,
        undefined,
        undefined,
        undefined,
        fakes.store
      ] as unknown as Parameters<typeof registerPtyHandlers>
      registerPtyHandlers(...args)
    } else {
      registerWithFakes(mainWindow, fakes.runtime, fakes.store)
    }
    return {
      ...fakes,
      runtime,
      restore: () => handlers.get('pty:restoreSavedAgent')!(null, request)
    }
  }

  it('reattaches only the saved owner, without sending a launch request', async () => {
    const { restore, providerSpawn, shutdown } = passiveHarness()
    await expect(restore()).resolves.toMatchObject({
      id: 'pty-old',
      incarnationId: 'inc-old',
      isReattach: true
    })
    expect(providerSpawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        attachOnly: true,
        sessionId: 'pty-old',
        expectedIncarnationId: 'inc-old',
        expectedIncarnationIsAuthoritative: true,
        passiveRestore: true,
        command: undefined
      })
    )
    expect(shutdown).not.toHaveBeenCalled()
  })

  it.each(['separate', 'same pty', 'same leaf', 'unknown tab owner'] as const)(
    'checks exact persisted split ownership before passive reconnect (%s)',
    async (ownership) => {
      const { restore, providerSpawn, store, shutdown } = passiveHarness()
      const session = store.getWorkspaceSession()
      const layout = session.terminalLayoutsByTabId[tabId]
      const siblingLeaf = '34343434-3434-4434-8434-343434343434'
      const siblingPty = ownership === 'same pty' ? 'pty-old' : 'pty-sibling'
      Object.assign(layout, {
        root: {
          type: 'split',
          direction: 'horizontal',
          first: { type: 'leaf', leafId: ownership === 'same leaf' ? leafId : siblingLeaf },
          second: layout.root
        }
      })
      layout.ptyIdsByLeafId[siblingLeaf] = siblingPty
      session.tabsByWorktree[worktreeId][0].ptyId =
        ownership === 'unknown tab owner' ? 'pty-other' : siblingPty
      if (ownership === 'separate') {
        await expect(restore()).resolves.toMatchObject({ id: 'pty-old', isReattach: true })
        expect(providerSpawn).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            attachOnly: true,
            passiveRestore: true,
            sessionId: 'pty-old',
            expectedIncarnationId: 'inc-old'
          })
        )
        expect(store.getWorkspaceSession().terminalLayoutsByTabId[tabId].ptyIdsByLeafId).toEqual({
          [leafId]: 'pty-old',
          [siblingLeaf]: 'pty-sibling'
        })
        expect(store.getWorkspaceSession().tabsByWorktree[worktreeId][0].ptyId).toBe('pty-sibling')
      } else {
        await expect(restore()).rejects.toThrow('terminal_pane_owner_changed')
        expect(providerSpawn).not.toHaveBeenCalled()
      }
      expect(shutdown).not.toHaveBeenCalled()
    }
  )

  it('never starts a replacement or removes the saved binding if the terminal vanished after the probe', async () => {
    const { restore, providerSpawn, store, shutdown } = passiveHarness(true)
    await expect(restore()).rejects.toThrow('terminal_pane_not_live')
    expect(providerSpawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ attachOnly: true, passiveRestore: true })
    )
    expect(shutdown).not.toHaveBeenCalled()
    expect(store.setWorkspaceSession).not.toHaveBeenCalled()
    expect(store.getWorkspaceSession().terminalLayoutsByTabId[tabId].ptyIdsByLeafId[leafId]).toBe(
      'pty-old'
    )
  })

  it('refuses to treat a saved PTY id alone as proof of a surviving agent', async () => {
    const { restore, providerSpawn, store } = passiveHarness()
    delete store.getWorkspaceSession().terminalPtyIncarnationsByPaneKey[paneKey]
    await expect(restore()).rejects.toThrow('terminal_pane_owner_changed')
    expect(providerSpawn).not.toHaveBeenCalled()
  })

  it('does not follow a new physical owner while waiting for startup', async () => {
    const { restore, providerSpawn, store } = passiveHarness()
    const pending = restore()
    store.getWorkspaceSession().terminalPtyIncarnationsByPaneKey[paneKey] = 'inc-new'
    await expect(pending).rejects.toThrow('terminal_pane_owner_changed')
    expect(providerSpawn).not.toHaveBeenCalled()
  })

  it('refuses a competing creator rather than waiting on or joining its launch', async () => {
    const { restore, providerSpawn } = passiveHarness()
    const release = claimRuntimePaneCreate(makePaneSpawnReservationKey(worktreeId, null, paneKey)!)
    try {
      await expect(restore()).rejects.toThrow('terminal_pane_owner_changed')
      expect(providerSpawn).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('does not publish to a tab rebound while the provider was answering', async () => {
    const { restore, providerSpawn, store, shutdown } = passiveHarness()
    providerSpawn.mockImplementationOnce(async () => {
      store.getWorkspaceSession().tabsByWorktree[worktreeId][0].ptyId = 'successor'
      return { id: 'pty-old', incarnationId: 'inc-old', isReattach: true }
    })
    await expect(restore()).rejects.toThrow('terminal_pane_owner_changed')
    expect(providerSpawn).toHaveBeenCalledOnce()
    expect(store.setWorkspaceSession).not.toHaveBeenCalled()
    expect(shutdown).not.toHaveBeenCalled()
  })

  function emitExit(provider: ReturnType<typeof passiveHarness>['provider']) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- The fixture records the registered provider listener without its argument type.
    const onExit = provider.onExit.mock.calls.at(-1) as unknown as [
      (e: { id: string; code: number; incarnationId: string }) => void
    ]
    onExit[0]({ id: 'pty-old', code: 0, incarnationId: 'inc-old' })
  }

  it('retires a normal exit after passive registration has settled', async () => {
    const { restore, store, provider } = passiveHarness(false, true)
    await expect(restore()).resolves.toMatchObject({
      id: 'pty-old',
      incarnationId: 'inc-old',
      isReattach: true
    })
    emitExit(provider)
    expect(store.setWorkspaceSession).toHaveBeenCalledOnce()
    expect(store.setWorkspaceSession.mock.calls[0][0].terminalLayoutsByTabId[tabId]).toBeUndefined()
  })

  it.each([false, true])(
    'retains saved history across provider exit during a binding write (known surface: %s)',
    async (known) => {
      const { runtime, restore, store, provider, providerSpawn, shutdown } = passiveHarness(
        false,
        true
      )
      const prior = structuredClone(store.getWorkspaceSession())
      // The fake's binding operations own the local partition; a runtime retirement
      // writes through the store setter rather than those binding operations.
      store.setWorkspaceSession.mockImplementation((next) =>
        Object.assign(store.getWorkspaceSession(), next)
      )
      if (known) {
        runtime!.registerPty('pty-old', worktreeId, null, {
          tabId,
          leafId,
          incarnationId: 'inc-old'
        })
      }
      const write = Promise.withResolvers<void>()
      const persist = store.persistPtyBinding.getMockImplementation()!
      store.persistPtyBinding.mockImplementationOnce(async (...args) => {
        const result = await persist(...args)
        await write.promise
        return result
      })
      const pending = restore()
      await vi.waitFor(() => expect(store.persistPtyBinding).toHaveBeenCalledOnce())
      emitExit(provider)
      write.resolve()
      await expect(pending).rejects.toThrow(
        /terminal_pane_owner_changed|agent_session_exited_during_start/
      )
      expect(store.setWorkspaceSession).not.toHaveBeenCalled()
      expect(runtime!.getPtyLivenessVerdict('pty-old')?.status).toBe('exited')
      expect(store.getWorkspaceSession().tabsByWorktree).toEqual(prior.tabsByWorktree)
      expect(
        store.getWorkspaceSession().terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId[leafId]
      ).toBe('pty-old')
      expect(store.getWorkspaceSession().terminalPtyIncarnationsByPaneKey[paneKey]).toBe('inc-old')
      expect(store.getWorkspaceSession()).toHaveProperty([
        'sleepingAgentSessionsByPaneKey',
        paneKey
      ])
      expect(providerSpawn).toHaveBeenCalledOnce()
      expect(shutdown).not.toHaveBeenCalled()
    }
  )

  it('refuses an old restart after another owner has already claimed the pane', async () => {
    const { shutdown, providerSpawn, store, runtime } = installRestartHarness()
    store.getWorkspaceSession().terminalLayoutsByTabId[tabId].ptyIdsByLeafId[leafId] = 'successor'
    registerWithFakes(mainWindow, runtime, store)
    await expect(
      handlers.get('pty:spawn')!(null, restartSpawnArgs({ replacesPtyId: 'pty-old' }))
    ).rejects.toThrow('terminal_pane_owner_changed')
    expect(shutdown).not.toHaveBeenCalled()
    expect(providerSpawn).not.toHaveBeenCalled()
    expect(store.setWorkspaceSession).not.toHaveBeenCalled()
  })
})
