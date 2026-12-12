import { bindPtyConnectionTestMocks } from './pty-connection-mocks.spec'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import { ORCA_LAYOUT_OWNER_IS_MAIN } from '../../../../shared/layout-owner-switch'
import {
  bindsPaneInStore,
  expectNoWindowStart,
  expectWindowStartAskedMain,
  mainLayoutApplyTransport,
  mainStartsPaneAs
} from './pty-connection-test-main-pane-start-fixtures'
import { createDeferred, flushAsyncTicks } from './pty-connection-test-async'
import {
  LEAF_2,
  createMockTransport,
  createPane,
  createManager,
  type MockTransport,
  type MockPane
} from './pty-connection-test-pane-fixtures'
import {
  buildPaneConnectionDeps,
  type PtyConnectionAgentTitleMocks,
  bindPaneAgentTitleMocks
} from './pty-connection-test-deps'
import { createInitialStoreState } from './pty-connection-test-store-fixtures'
import type { StoreState } from './pty-connection-test-store-state'

import type { connectPanePty } from './pty-connection'
import {
  installTerminalTestGlobals,
  restoreTerminalTestGlobals
} from './pty-connection-test-environment'
import { mockPanePtyArgs } from './pty-connection-test-connect-mock-pane'

type HiddenPaneBinding = {
  dispose: () => void
  noteVisibilityResume: () => void
  wakeHibernatedAgentIfArmed: (claimed?: Set<string>) => string | null
}

const PANE_KEY = makePaneKey('tab-1', LEAF_2)
const DEAD_SESSION_ID = 'wt-1@@dead-session'
const MAIN_PTY_ID = 'pty-main'

/** After a relaunch: one sleeping agent pane with no live PTY. */
export function registerPtyConnectionHiddenSleepingResumeTests(): void {
  let mockStoreState: StoreState
  let transportFactoryQueue: MockTransport[] = []
  let createdTransportOptions: Record<string, unknown>[] = []
  let storeSubscribers: ((state: StoreState) => void)[] = []
  let connectPanePtyRef: typeof connectPanePty | null = null

  function seedSleepingPane(
    restoredPtyId: string | null,
    record: Record<string, unknown> = {}
  ): void {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture state carries every field connectPanePty reads; the tab and record literals are partial by design.
    mockStoreState = {
      ...mockStoreState,
      tabsByWorktree: { 'wt-1': [{ id: 'tab-1', ptyId: restoredPtyId }] },
      ptyIdsByTabId: { 'tab-1': [] },
      terminalLayoutsByTabId: {
        'tab-1': {
          root: { type: 'leaf', leafId: LEAF_2 },
          activeLeafId: LEAF_2,
          expandedLeafId: null,
          ptyIdsByLeafId: restoredPtyId ? { [LEAF_2]: restoredPtyId } : {}
        }
      },
      settings: { ...mockStoreState.settings, agentCmdOverrides: {} },
      agentStatusByPaneKey: {},
      sleepingAgentSessionsByPaneKey: {
        [PANE_KEY]: {
          paneKey: PANE_KEY,
          tabId: 'tab-1',
          worktreeId: 'wt-1',
          agent: 'codex',
          providerSession: { key: 'session_id', id: 'codex-session-1' },
          prompt: 'finish the task',
          state: 'working',
          capturedAt: 1,
          updatedAt: 1,
          origin: 'quit',
          ...record
        }
      }
    } as StoreState
  }

  function connectHiddenPane(
    restoredPtyId: string | null,
    agentTitleMocks: PtyConnectionAgentTitleMocks,
    initiallyVisible = false,
    pane = createPane(2)
  ): {
    transport: MockTransport
    binding: HiddenPaneBinding
    isVisibleRef: { current: boolean }
  } {
    const transport = createResumingTransport()
    transport.abandonPreconnectInput = vi.fn()
    transportFactoryQueue.push(transport)
    const isVisibleRef = { current: initiallyVisible }
    const deps = buildPaneConnectionDeps(() => mockStoreState, {
      restoredLeafId: LEAF_2,
      restoredPtyIdByLeafId: restoredPtyId ? { [LEAF_2]: restoredPtyId } : {},
      isVisibleRef
    })
    return { transport, binding: connectPane(deps, agentTitleMocks, pane), isVisibleRef }
  }

  /** A pane transport with no PTY until a connect binds one, as after a relaunch. */
  function createResumingTransport(): MockTransport {
    const transport = createMockTransport()
    transport.connect.mockImplementation(async (opts: { sessionId?: string }) => {
      const ptyId = opts.sessionId ?? 'resumed-pty'
      transport.getPtyId.mockReturnValue(ptyId)
      return opts.sessionId ? { id: ptyId } : ptyId
    })
    return transport
  }

  function connectPane(
    deps: ReturnType<typeof buildPaneConnectionDeps>,
    agentTitleMocks: PtyConnectionAgentTitleMocks,
    pane: MockPane = createPane(2)
  ): HiddenPaneBinding {
    const args = mockPanePtyArgs(pane, createManager(2), deps)
    bindPaneAgentTitleMocks(args[2], agentTitleMocks)

    return connectPanePtyRef!(...args)
  }

  function setHostLiveness(isLive: boolean | null): void {
    vi.mocked(window.api.pty.hasPty).mockResolvedValue(isLive)
  }

  async function advertiseSavedTerminal(): Promise<void> {
    const { useAppStore } = await import('@/store')
    const { createWorkspaceTerminalReconnectActions } =
      await import('@/store/terminals/workspace-terminal-reconnect')
    Object.assign(mockStoreState, {
      pendingReconnectWorktreeIds: ['wt-1'],
      pendingReconnectTabByWorktree: { 'wt-1': ['tab-1'] },
      pendingReconnectPtyIdByTabId: { 'tab-1': DEAD_SESSION_ID }
    })
    await createWorkspaceTerminalReconnectActions(
      (patch) => Object.assign(mockStoreState, patch),
      useAppStore.getState
    ).reconnectPersistedTerminals()
    expect(mockStoreState.ptyIdsByTabId?.['tab-1']).toEqual([DEAD_SESSION_ID])
    expect(window.api.pty.hasPty).not.toHaveBeenCalled()
  }

  function resumeCommands(transport: MockTransport): (string | undefined)[] {
    return transport.connect.mock.calls.map((call) => call[0]?.command)
  }

  async function expectAttachedToMainStart(transport: MockTransport): Promise<void> {
    await expectWindowStartAskedMain(transport, PANE_KEY, mockStoreState)
    expect(transport.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: MAIN_PTY_ID, attachOnlyView: true })
    )
  }

  describe('connectPanePty', () => {
    beforeEach(async () => {
      vi.resetModules()
      vi.clearAllMocks()
      transportFactoryQueue = []
      createdTransportOptions = []
      storeSubscribers = []
      mockStoreState = createInitialStoreState(() => mockStoreState)
      bindPtyConnectionTestMocks({
        getState: () => mockStoreState,
        getTransportQueue: () => transportFactoryQueue,
        getTransportOptions: () => createdTransportOptions,
        getStoreSubscribers: () => storeSubscribers,
        setStoreSubscribers: (subscribers) => {
          storeSubscribers = subscribers
        }
      })
      await installTerminalTestGlobals()
      connectPanePtyRef = (await import('./pty-connection')).connectPanePty
      ;(await mainLayoutApplyTransport()).reset()
      await mainStartsPaneAs({
        ptyId: MAIN_PTY_ID,
        bind: bindsPaneInStore(() => mockStoreState, 'tab-1', LEAF_2)
      })
    })

    afterEach(async () => {
      await restoreTerminalTestGlobals()
    })

    async function useLinuxPlatform(): Promise<void> {
      vi.mocked(window.api.platform.get).mockReturnValue({
        ...window.api.platform.get(),
        platform: 'linux',
        osRelease: '6'
      })
      const { resetRendererAppPlatformCacheForTests } = await import('@/lib/renderer-app-platform')
      resetRendererAppPlatformCacheForTests()
    }

    it.each([true, false])(
      'leaves an unbound saved Linux agent available in history without starting it (initially visible=%s)',
      async (initiallyVisible) => {
        await useLinuxPlatform()
        seedSleepingPane(null)
        const original = mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]!
        const orphanPaneKey = makePaneKey('prior-tab', LEAF_2)
        mockStoreState.sleepingAgentSessionsByPaneKey[orphanPaneKey] = {
          ...original,
          paneKey: orphanPaneKey,
          tabId: 'prior-tab'
        }
        const { resumeSleepingAgentSessionsForWorktree } =
          await import('@/lib/resume-sleeping-agent-session')
        expect(resumeSleepingAgentSessionsForWorktree('wt-1')).toBe(0)
        const pane = createPane(2)
        pane.terminal.write('Already painted history')
        const { transport, binding, isVisibleRef } = connectHiddenPane(
          null,
          await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
          initiallyVisible,
          pane
        )
        await flushAsyncTicks(15)
        expectNoWindowStart(transport, mockStoreState)
        expect(transport.connect).not.toHaveBeenCalled()
        isVisibleRef.current = true
        binding.noteVisibilityResume()
        await flushAsyncTicks(10)
        expectNoWindowStart(transport, mockStoreState)
        expect(transport.connect).not.toHaveBeenCalled()
        expect(window.api.pty.hasPty).not.toHaveBeenCalled()
        expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
        expect(transport.sendInput).not.toHaveBeenCalled()
        expect(pane.terminal.options.disableStdin).toBe(true)
        expect(pane.terminal.clear).not.toHaveBeenCalled()
        expect(pane.terminal.write).toHaveBeenCalledExactlyOnceWith('Already painted history')
        expect(mockStoreState.clearSleepingAgentSession).not.toHaveBeenCalled()
        expect(mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(original)
        expect(mockStoreState.sleepingAgentSessionsByPaneKey[orphanPaneKey]).toBeDefined()
        binding.dispose()
        expect(pane.terminal.options.disableStdin).toBeUndefined()
      }
    )

    it.each([
      { worktreeId: 'wt-1', sameSession: true, remote: false, sweepFirst: true },
      { worktreeId: 'wt-1', sameSession: false, remote: false, sweepFirst: false },
      { worktreeId: 'wt-2', sameSession: true, remote: false, sweepFirst: true },
      { worktreeId: 'wt-2', sameSession: true, remote: false, sweepFirst: false },
      { worktreeId: 'wt-2', sameSession: true, remote: true, sweepFirst: false }
    ])(
      'honors a saved quit claim when a live note mounts ($worktreeId, same=$sameSession, remote=$remote, sweep=$sweepFirst)',
      async ({ worktreeId, sameSession, remote, sweepFirst }) => {
        await useLinuxPlatform()
        seedSleepingPane(null, { origin: 'live' })
        const live = mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]!
        const priorKey = makePaneKey('prior-tab', LEAF_2)
        if (worktreeId !== 'wt-1') {
          mockStoreState.repos.push({ id: 'repo2', connectionId: remote ? 'ssh-1' : null })
          mockStoreState.worktreesByRepo.repo2 = [
            { id: worktreeId, repoId: 'repo2', path: '/tmp/wt-2' }
          ]
          mockStoreState.tabsByWorktree[worktreeId] = []
        }
        mockStoreState.tabsByWorktree[worktreeId]!.push({ id: 'prior-tab', ptyId: null })
        mockStoreState.terminalLayoutsByTabId!['prior-tab'] =
          mockStoreState.terminalLayoutsByTabId!['tab-1']!
        const quit = {
          ...live,
          paneKey: priorKey,
          tabId: 'prior-tab',
          worktreeId,
          connectionId: remote ? 'ssh-1' : null,
          origin: 'quit',
          providerSession: { key: 'session_id', id: sameSession ? 'codex-session-1' : 'other' }
        }
        mockStoreState.sleepingAgentSessionsByPaneKey[priorKey] = quit
        if (sweepFirst) {
          mockStoreState.pendingStartupByTabId = {}
          mockStoreState.automaticAgentResumeClaimsByTabId = {}
          const launcher = await import('@/lib/sleeping-agent-session-launch')
          const { resumeSleepingAgentSessionsForWorktree } =
            await import('@/lib/resume-sleeping-agent-session')
          const start = vi.spyOn(launcher, 'launchSleepingAgentSession').mockReturnValue(true)
          try {
            expect(resumeSleepingAgentSessionsForWorktree('wt-1')).toBe(0)
            expect(start).not.toHaveBeenCalled()
          } finally {
            start.mockRestore()
          }
        }
        const pane = createPane(2)
        const { transport, binding } = connectHiddenPane(
          null,
          await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
          true,
          pane
        )
        try {
          await flushAsyncTicks(15)
          expect(mockStoreState.sleepingAgentSessionsByPaneKey[priorKey]).toBe(quit)
          if (sameSession && !remote) {
            expectNoWindowStart(transport, mockStoreState)
            expect(transport.connect).not.toHaveBeenCalled()
            expect(pane.terminal.options.disableStdin).toBe(true)
            expect(mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(live)
          } else if (ORCA_LAYOUT_OWNER_IS_MAIN) {
            await expectAttachedToMainStart(transport)
          } else {
            expect(resumeCommands(transport)[0]).toContain("'resume' 'codex-session-1'")
          }
        } finally {
          binding.dispose()
        }
      }
    )

    it.each(['pty-in-flight', null])(
      'joins an already requested pane start but never retries it on passive restore (result=%s)',
      async (result) => {
        await useLinuxPlatform()
        seedSleepingPane(null)
        const { pendingSpawnByPaneKey } = await import('./pty-connection/pty-connect-limits')
        const pending = createDeferred<string | null>()
        const key = JSON.stringify([PANE_KEY, 0])
        pendingSpawnByPaneKey.set(key, pending.promise)
        const pane = createPane(2)
        const { transport, binding } = connectHiddenPane(
          null,
          await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
          true,
          pane
        )
        try {
          await flushAsyncTicks(10)
          expect(transport.connect).not.toHaveBeenCalled()
          expect(transport.attach).not.toHaveBeenCalled()
          pending.resolve(result)
          await flushAsyncTicks(12)
          expectNoWindowStart(transport, mockStoreState)
          expect(transport.connect).not.toHaveBeenCalled()
          if (result) {
            expect(transport.attach).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ existingPtyId: result })
            )
            expect(pane.terminal.options.disableStdin).not.toBe(true)
          } else {
            expect(transport.attach).not.toHaveBeenCalled()
            expect(pane.terminal.options.disableStdin).toBe(true)
          }
        } finally {
          pendingSpawnByPaneKey.delete(key)
          binding.dispose()
        }
      }
    )

    it.each([null, DEAD_SESSION_ID])(
      'keeps ordinary Linux shell starts and bound reattaches on their existing paths (saved PTY=%s)',
      async (savedPtyId) => {
        await useLinuxPlatform()
        seedSleepingPane(savedPtyId)
        if (!savedPtyId) {
          mockStoreState.sleepingAgentSessionsByPaneKey = {}
        }
        const { transport } = connectHiddenPane(
          savedPtyId,
          await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
          true
        )
        await flushAsyncTicks(15)
        if (savedPtyId) {
          expect(transport.connect).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ sessionId: savedPtyId })
          )
        } else if (ORCA_LAYOUT_OWNER_IS_MAIN) {
          await expectWindowStartAskedMain(transport, PANE_KEY, mockStoreState)
        } else {
          expect(transport.connect).toHaveBeenCalledOnce()
          expect(resumeCommands(transport)).toEqual([undefined])
        }
      }
    )

    it.each(
      [true, false].flatMap((advertised) =>
        [true, false].flatMap((visible) =>
          [false, null].map((live) => ({ advertised, visible, live }))
        )
      )
    )(
      'keeps a saved Linux terminal in history without a confirmed live target (advertised=$advertised, visible=$visible, live=$live)',
      async ({ advertised, visible, live }) => {
        await useLinuxPlatform()
        seedSleepingPane(DEAD_SESSION_ID)
        if (advertised) {
          await advertiseSavedTerminal()
        }
        setHostLiveness(live)
        const original = mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]
        const prior = makePaneKey('prior-tab', LEAF_2)
        mockStoreState.sleepingAgentSessionsByPaneKey[prior] = {
          ...original!,
          paneKey: prior,
          tabId: 'prior-tab'
        }
        mockStoreState.pendingStartupByTabId = {}
        mockStoreState.automaticAgentResumeClaimsByTabId = {}
        const launcher = await import('@/lib/sleeping-agent-session-launch')
        const { resumeSleepingAgentSessionsForWorktree } =
          await import('@/lib/resume-sleeping-agent-session')
        const start = vi.spyOn(launcher, 'launchSleepingAgentSession').mockReturnValue(true)
        try {
          expect(resumeSleepingAgentSessionsForWorktree('wt-1')).toBe(0)
          expect(start).not.toHaveBeenCalled()
        } finally {
          start.mockRestore()
        }
        const pane = createPane(2)
        const { transport, binding, isVisibleRef } = connectHiddenPane(
          DEAD_SESSION_ID,
          await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
          visible,
          pane
        )
        try {
          await flushAsyncTicks(15)
          isVisibleRef.current = true
          binding.noteVisibilityResume()
          await flushAsyncTicks(10)
          expectNoWindowStart(transport, mockStoreState)
          expect(transport.connect).not.toHaveBeenCalled()
          expect(transport.attach).not.toHaveBeenCalled()
          expect(window.api.pty.hasPty).toHaveBeenCalledExactlyOnceWith(DEAD_SESSION_ID)
          expect(pane.terminal.options.disableStdin).toBe(true)
          expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
          expect(mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(original)
          expect(mockStoreState.tabsByWorktree['wt-1']![0]!.ptyId).toBe(DEAD_SESSION_ID)
          expect(mockStoreState.sleepingAgentSessionsByPaneKey[prior]).toBeDefined()
        } finally {
          binding.dispose()
        }
      }
    )

    it('adopts an existing eager Linux terminal without issuing a launch or host probe', async () => {
      await useLinuxPlatform()
      seedSleepingPane(DEAD_SESSION_ID)
      await advertiseSavedTerminal()
      const { getEagerPtyBufferHandle } = await import('./pty-dispatcher')
      vi.mocked(getEagerPtyBufferHandle).mockReturnValueOnce({ flush: () => '', dispose: () => {} })
      const { transport, binding } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(15)
        expect(window.api.pty.hasPty).not.toHaveBeenCalled()
        expect(transport.attach).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ existingPtyId: DEAD_SESSION_ID })
        )
        expect(transport.connect).not.toHaveBeenCalled()
      } finally {
        binding.dispose()
      }
    })

    it.each([
      'dispose',
      'new record',
      'new terminal',
      'new generation',
      'probe failure',
      'heartbeat'
    ] as const)(
      'applies Linux restore liveness only to the same pane and provider session (%s)',
      async (race) => {
        await useLinuxPlatform()
        seedSleepingPane(DEAD_SESSION_ID)
        const probe = createDeferred<boolean | null>()
        vi.mocked(window.api.pty.hasPty).mockReturnValueOnce(probe.promise)
        const pane = createPane(2)
        const { transport, binding } = connectHiddenPane(
          DEAD_SESSION_ID,
          await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
          true,
          pane
        )
        try {
          await flushAsyncTicks(10)
          expect(window.api.pty.hasPty).toHaveBeenCalledExactlyOnceWith(DEAD_SESSION_ID)
          expect(transport.connect).not.toHaveBeenCalled()
          if (race === 'dispose') {
            binding.dispose()
          } else if (race === 'new record') {
            seedSleepingPane(DEAD_SESSION_ID, {
              providerSession: { key: 'session_id', id: 'another-session' }
            })
          } else if (race === 'new terminal') {
            mockStoreState.tabsByWorktree['wt-1']![0]!.ptyId = 'wt-1@@replacement'
          } else if (race === 'new generation') {
            mockStoreState.tabsByWorktree['wt-1']![0]!.generation = 1
          } else if (race === 'heartbeat') {
            const original = mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]!
            mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY] = { ...original, updatedAt: 2 }
          }
          if (race === 'probe failure') {
            probe.reject(new Error('host unavailable'))
          } else {
            probe.resolve(true)
          }
          await flushAsyncTicks(15)
          if (race === 'heartbeat') {
            expect(transport.connect).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ sessionId: DEAD_SESSION_ID })
            )
            expect(pane.terminal.options.disableStdin).not.toBe(true)
            return
          }
          expectNoWindowStart(transport, mockStoreState)
          expect(transport.connect).not.toHaveBeenCalled()
          expect(transport.attach).not.toHaveBeenCalled()
          expect(mockStoreState.clearSleepingAgentSession).not.toHaveBeenCalled()
          expect(pane.terminal.options.disableStdin === true).toBe(
            race !== 'dispose' && race !== 'new generation'
          )
        } finally {
          if (race !== 'dispose') {
            binding.dispose()
          }
        }
      }
    )

    it('waits for the reveal before resuming a hidden pane that has no PTY to reattach', async () => {
      seedSleepingPane(null)
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)

      expect(transport.connect).not.toHaveBeenCalled()
      expect(mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBeDefined()

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)

      expect(transport.connect).toHaveBeenCalledTimes(1)
      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        await expectAttachedToMainStart(transport)
        return
      }
      expect(resumeCommands(transport)[0]).toContain("'resume' 'codex-session-1'")
    })

    it('holds a hidden reattach the host reports gone, then reattaches it on reveal', async () => {
      seedSleepingPane(DEAD_SESSION_ID)
      setHostLiveness(false)
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)

      expect(transport.connect).not.toHaveBeenCalled()

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)

      expect(transport.connect).toHaveBeenCalledTimes(1)
      // The reveal takes the same reattach a visible pane would, so the host restores its scrollback.
      expect(transport.connect.mock.calls[0]?.[0]).toMatchObject({ sessionId: DEAD_SESSION_ID })
      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        expect(transport.connect.mock.calls[0]?.[0]).toMatchObject({ attachOnlyView: true })
        expectNoWindowStart(transport, mockStoreState)
        return
      }
      expect(resumeCommands(transport)[0]).toContain("'resume' 'codex-session-1'")
    })

    it.each([
      ['live', true],
      ['unverifiable', null]
    ] as const)('reattaches a hidden %s session at mount', async (_label, isLive) => {
      seedSleepingPane(DEAD_SESSION_ID)
      setHostLiveness(isLive)
      const { transport } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)

      expect(transport.connect).toHaveBeenCalledTimes(1)
      expect(transport.connect.mock.calls[0]?.[0]).toMatchObject({ sessionId: DEAD_SESSION_ID })
    })

    it('resumes a hidden pane at mount when a background mount asked for its tab', async () => {
      seedSleepingPane(null)
      const { requestSleepingAgentWakeOnMount } = await import('@/lib/sleeping-agent-wake-requests')
      requestSleepingAgentWakeOnMount('wt-1', ['tab-1'])
      const { transport } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)

      expect(transport.connect).toHaveBeenCalledTimes(1)
      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        await expectAttachedToMainStart(transport)
        return
      }
      expect(resumeCommands(transport)[0]).toContain("'resume' 'codex-session-1'")
    })

    it('keeps an initial hidden workspace-sleep wake explicit', async () => {
      seedSleepingPane(null, { origin: 'worktree-sleep' })
      const resumeSleptPane = vi.fn(async () => true)
      window.api.worktrees = { ...window.api.worktrees, resumeSleptPane }
      const { requestSleepingAgentWakeOnMount } = await import('@/lib/sleeping-agent-wake-requests')
      requestSleepingAgentWakeOnMount('wt-1', ['tab-1'])
      connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(20)
      expect(resumeSleptPane).toHaveBeenCalledWith(
        { worktreeId: 'wt-1', tabId: 'tab-1', leafId: LEAF_2 },
        undefined
      )
    })

    it('resumes a held hidden pane immediately on a phone wake', async () => {
      seedSleepingPane(DEAD_SESSION_ID)
      setHostLiveness(false)
      const { transport, binding } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      expect(transport.connect).not.toHaveBeenCalled()

      const claimed = new Set<string>()
      expect(binding.wakeHibernatedAgentIfArmed(claimed)).not.toBeNull()
      expect(binding.wakeHibernatedAgentIfArmed(claimed)).toBeNull()
      await flushAsyncTicks(10)

      expect(transport.connect).toHaveBeenCalledTimes(1)
      expect(transport.connect.mock.calls[0]?.[0]).toMatchObject({ sessionId: DEAD_SESSION_ID })
    })

    it('owns its record while held, so an activation sweep does not relaunch it elsewhere', async () => {
      seedSleepingPane(null)
      const { isPaneSpawnDeferred } = await import('@/lib/pane-spawn-deferral-registry')
      const { binding, isVisibleRef } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(true)

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)
      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(false)
    })

    it('keeps a background wake released through a failed reattach fallback', async () => {
      seedSleepingPane(DEAD_SESSION_ID)
      setHostLiveness(false)
      const { requestSleepingAgentWakeOnMount } = await import('@/lib/sleeping-agent-wake-requests')
      requestSleepingAgentWakeOnMount('wt-1', ['tab-1'])
      const transport = createMockTransport()
      // The reattach comes back with no PTY, so the pane falls back to a fresh resume.
      transport.connect.mockResolvedValueOnce(undefined).mockResolvedValue('resumed-pty')
      transportFactoryQueue.push(transport)
      connectPane(
        buildPaneConnectionDeps(() => mockStoreState, {
          restoredLeafId: LEAF_2,
          restoredPtyIdByLeafId: { [LEAF_2]: DEAD_SESSION_ID },
          isVisibleRef: { current: false }
        }),
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(20)

      expect(transport.connect).toHaveBeenCalledTimes(2)
      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        await expectAttachedToMainStart(transport)
        return
      }
      expect(resumeCommands(transport)[1]).toContain("'resume' 'codex-session-1'")
    })

    it('keeps owning its record while the woken resume is still starting', async () => {
      seedSleepingPane(null)
      const { isPaneSpawnDeferred } = await import('@/lib/pane-spawn-deferral-registry')
      const spawn = createDeferred<string>()
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      transport.connect.mockImplementation(() =>
        spawn.promise.then((ptyId) => {
          transport.getPtyId.mockReturnValue(ptyId)
          return ptyId
        })
      )
      await flushAsyncTicks(10)

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)
      expect(transport.connect).toHaveBeenCalledTimes(1)
      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(true)

      spawn.resolve('resumed-pty')
      await flushAsyncTicks(10)
      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(false)
    })

    it('does not count a later in-session sleep of the woken pane as held', async () => {
      seedSleepingPane(null)
      const { isPaneSpawnDeferred } = await import('@/lib/pane-spawn-deferral-registry')
      const isVisibleRef = { current: false }
      const transport = createResumingTransport()
      transportFactoryQueue.push(transport)
      const binding = connectPane(
        buildPaneConnectionDeps(() => mockStoreState, {
          restoredLeafId: LEAF_2,
          restoredPtyIdByLeafId: {},
          consumeSuppressedPtyExit: vi.fn(() => true),
          isVisibleRef
        }),
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)
      expect(transport.connect).toHaveBeenCalledTimes(1)

      // Hibernation sleeps the hidden pane again: its own wake, which the activation sweep may clean around.
      isVisibleRef.current = false
      seedSleepingPane(null, { state: 'done', origin: 'worktree-sleep' })
      const resumedPtyId = ORCA_LAYOUT_OWNER_IS_MAIN ? MAIN_PTY_ID : 'resumed-pty'
      mockStoreState.suppressedPtyExitIds[resumedPtyId] = true
      const onPtyExit = createdTransportOptions[0]?.onPtyExit
      if (typeof onPtyExit !== 'function') {
        throw new Error('expected the transport exit handler')
      }
      onPtyExit(resumedPtyId)
      await flushAsyncTicks(10)

      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(false)
      // The in-session wake is still armed, so the reveal resumes the pane again.
      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)
      expect(transport.connect).toHaveBeenCalledTimes(2)
      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        expect((await mainLayoutApplyTransport()).sentOfType('startPane')).toHaveLength(2)
        expectNoWindowStart(transport, mockStoreState)
      }
    })

    it('resumes a held pane whose record was re-captured for the same session', async () => {
      seedSleepingPane(null)
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      const held = mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]!
      mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY] = { ...held, updatedAt: 2 }

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)

      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        await expectAttachedToMainStart(transport)
        return
      }
      expect(resumeCommands(transport)[0]).toContain("'resume' 'codex-session-1'")
    })

    it('drops a held wake once the record names a different session', async () => {
      seedSleepingPane(null)
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      const held = mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY]!
      mockStoreState.sleepingAgentSessionsByPaneKey[PANE_KEY] = {
        ...held,
        providerSession: { key: 'session_id', id: 'codex-session-2' }
      }

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(10)

      expect(transport.connect).not.toHaveBeenCalled()
    })

    it('keeps holding while a woken reattach falls back to a fresh resume', async () => {
      seedSleepingPane(DEAD_SESSION_ID)
      setHostLiveness(false)
      const { isPaneSpawnDeferred } = await import('@/lib/pane-spawn-deferral-registry')
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      const fallback = createDeferred<string>()
      // The reattach comes back with no PTY; the fallback spawn is still starting.
      transport.connect.mockResolvedValueOnce(undefined).mockImplementationOnce(() =>
        fallback.promise.then((ptyId) => {
          transport.getPtyId.mockReturnValue(ptyId)
          return ptyId
        })
      )

      isVisibleRef.current = true
      binding.noteVisibilityResume()
      await flushAsyncTicks(20)
      expect(transport.connect).toHaveBeenCalledTimes(2)
      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(true)

      fallback.resolve('resumed-pty')
      await flushAsyncTicks(10)
      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(false)
    })

    it('keeps holding when an exit lands that its held wake did not start', async () => {
      seedSleepingPane(null)
      const { isPaneSpawnDeferred } = await import('@/lib/pane-spawn-deferral-registry')
      connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status')
      )
      await flushAsyncTicks(10)
      const onPtyExit = createdTransportOptions[0]?.onPtyExit
      if (typeof onPtyExit !== 'function') {
        throw new Error('expected the transport exit handler')
      }

      onPtyExit('stale-restored-pty')
      await flushAsyncTicks(10)

      expect(isPaneSpawnDeferred(PANE_KEY)).toBe(true)
    })
  })
}
