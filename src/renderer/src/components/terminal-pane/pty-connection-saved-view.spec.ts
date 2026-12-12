import { expect, it, vi } from 'vitest'
import type { SleepingAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import { ORCA_LAYOUT_OWNER_IS_MAIN } from '../../../../shared/layout-owner-switch'
import type { StoreState } from './pty-connection-test-store-state'
import {
  createPane,
  LEAF_1,
  LEAF_2,
  type MockPane,
  type MockTransport
} from './pty-connection-test-pane-fixtures'
import {
  expectNoWindowStart,
  expectWindowStartAskedMain
} from './pty-connection-test-main-pane-start-fixtures'
import type { PtyConnectionAgentTitleMocks } from './pty-connection-test-deps'
import { flushAsyncTicks } from './pty-connection-test-async'

export function registerSavedAgentViewTests({
  getState,
  useLinuxPlatform,
  seedSleepingPane,
  setHostLiveness,
  connectHiddenPane,
  advertiseSavedTerminal,
  deadSessionId: DEAD_SESSION_ID,
  paneKey: PANE_KEY
}: {
  getState: () => StoreState
  useLinuxPlatform: () => Promise<void>
  seedSleepingPane: (id: string | null) => void
  setHostLiveness: (live: boolean) => void
  advertiseSavedTerminal: () => Promise<void>
  deadSessionId: string
  paneKey: string
  connectHiddenPane: (
    id: string | null,
    mocks: PtyConnectionAgentTitleMocks,
    visible: boolean,
    pane?: MockPane,
    newSplitLeaf?: boolean
  ) => {
    transport: MockTransport
    binding: { dispose: () => void; noteVisibilityResume: () => void }
    isVisibleRef: { current: boolean }
  }
}): void {
  const sibling = 'wt-1@@sibling'
  function seedSplit(id: string | null, siblingId: string | null) {
    seedSleepingPane(id)
    const state = getState()
    state.pendingStartupByTabId = {}
    state.automaticAgentResumeClaimsByTabId = {}
    const snapshot = state.terminalLayoutsByTabId!['tab-1']!
    snapshot.root = {
      type: 'split',
      direction: 'vertical',
      first: { type: 'leaf', leafId: LEAF_1 },
      second: { type: 'leaf', leafId: LEAF_2 }
    }
    if (siblingId) {
      snapshot.ptyIdsByLeafId![LEAF_1] = siblingId
      state.ptyIdsByTabId!['tab-1'] = [siblingId]
      state.tabsByWorktree['wt-1']![0]!.ptyId = siblingId
    }
    return snapshot
  }

  function seedNumberedQuit(key: string) {
    const state = getState()
    const note = { ...state.sleepingAgentSessionsByPaneKey[PANE_KEY]!, paneKey: key }
    state.sleepingAgentSessionsByPaneKey = { [key]: note }
    return note
  }

  it.each(['tab-1:2', 'tab-1:9'])(
    'keeps a numbered Linux quit note through workspace activation (%s)',
    async (key) => {
      await useLinuxPlatform()
      seedSplit(null, null)
      const note = seedNumberedQuit(key)
      const state = getState()
      const launcher = await import('@/lib/sleeping-agent-session-launch')
      const start = vi.spyOn(launcher, 'launchSleepingAgentSession').mockReturnValue(true)
      const { resumeSleepingAgentSessionsForWorktree } =
        await import('@/lib/resume-sleeping-agent-session')
      try {
        expect(resumeSleepingAgentSessionsForWorktree('wt-1')).toBe(0)
        expect(start).not.toHaveBeenCalled()
        expect(state.clearSleepingAgentSession).not.toHaveBeenCalled()
        expect(state.sleepingAgentSessionsByPaneKey[key]).toBe(note)
      } finally {
        start.mockRestore()
      }
    }
  )

  it.each([
    { key: 'tab-1:2', split: true, id: null },
    { key: 'tab-1:9', split: false, id: null },
    { key: 'tab-1:2', split: true, id: DEAD_SESSION_ID },
    { key: 'tab-1:9', split: false, id: DEAD_SESSION_ID }
  ])(
    'does not treat a numbered Linux quit note as terminal ownership ($key, $id)',
    async ({ key, split, id }) => {
      await useLinuxPlatform()
      if (split) {
        seedSplit(id, sibling)
      } else {
        seedSleepingPane(id)
      }
      const note = seedNumberedQuit(key)
      const { transport, binding } = connectHiddenPane(
        id,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(20)
        expect(transport.connect).not.toHaveBeenCalled()
        expect(transport.attach).not.toHaveBeenCalled()
        expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
        expectNoWindowStart(transport, getState())
        expect(getState().sleepingAgentSessionsByPaneKey[key]).toBe(note)
      } finally {
        binding.dispose()
      }
    }
  )

  it.each([false, true])(
    'reserves a numbered Linux quit alias only on the same host (remote=$0)',
    async (remote) => {
      await useLinuxPlatform()
      seedSleepingPane(null)
      const state = getState()
      const saved = seedNumberedQuit('tab-1:2')
      const alias = {
        ...saved,
        connectionId: remote ? 'ssh-1' : null
      }
      state.sleepingAgentSessionsByPaneKey['tab-1:2'] = alias
      const live = { ...saved, paneKey: PANE_KEY, origin: 'live' }
      state.sleepingAgentSessionsByPaneKey[PANE_KEY] = live
      const { transport, binding } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(20)
        if (remote && ORCA_LAYOUT_OWNER_IS_MAIN) {
          await expectWindowStartAskedMain(transport, PANE_KEY, state)
        } else if (remote) {
          expect(transport.connect.mock.calls[0]?.[0]?.command).toContain(
            "'resume' 'codex-session-1'"
          )
        } else {
          expect(transport.connect).not.toHaveBeenCalled()
          expect(state.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(live)
        }
        expect(state.sleepingAgentSessionsByPaneKey['tab-1:2']).toBe(alias)
      } finally {
        binding.dispose()
      }
    }
  )

  it.each([true, false])(
    'does not claim a shell with its own stable terminal on a recycled numbered Linux quit slot (split=$0)',
    async (split) => {
      await useLinuxPlatform()
      const shell = 'wt-1@@my-shell'
      if (split) {
        seedSplit(shell, sibling)
      } else {
        seedSleepingPane(shell)
      }
      const note = seedNumberedQuit('tab-1:2')
      getState().ptyIdsByTabId!['tab-1']!.push(shell)
      setHostLiveness(true)
      const { transport, binding } = connectHiddenPane(
        shell,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(20)
        expect(transport.connect).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionId: shell })
        )
        expect(transport.connect.mock.calls[0]?.[0]?.command).toBeUndefined()
        expect(transport.connect.mock.calls[0]?.[0]?.passiveRestore).toBeUndefined()
        expect(getState().sleepingAgentSessionsByPaneKey['tab-1:2']).toBe(note)
      } finally {
        binding.dispose()
      }
    }
  )

  it('starts a fresh shell on a reused numbered Linux quit slot without consuming history', async () => {
    await useLinuxPlatform()
    seedSplit(null, sibling)
    const note = seedNumberedQuit('tab-1:2')
    const { transport, binding } = connectHiddenPane(
      null,
      await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
      true,
      createPane(2),
      true
    )
    try {
      await flushAsyncTicks(20)
      if (ORCA_LAYOUT_OWNER_IS_MAIN) {
        await expectWindowStartAskedMain(transport, PANE_KEY, getState())
      } else {
        expect(transport.connect).toHaveBeenCalledOnce()
        const request = transport.connect.mock.calls[0]?.[0]
        expect(request?.command).toBeUndefined()
        expect(request?.sessionId).toBeFalsy()
      }
      expect(getState().sleepingAgentSessionsByPaneKey['tab-1:2']).toBe(note)
      expect(getState().clearSleepingAgentSession).not.toHaveBeenCalled()
    } finally {
      binding.dispose()
    }
  })

  it('does not launch a live status alias of a numbered Linux quit record in a different split slot', async () => {
    await useLinuxPlatform()
    seedSplit(DEAD_SESSION_ID, sibling)
    const note = seedNumberedQuit('tab-1:1')
    getState().ptyIdsByTabId!['tab-1']!.push(DEAD_SESSION_ID)
    getState().agentStatusByPaneKey[PANE_KEY] = {
      agentType: 'codex',
      state: 'working',
      providerSession: { key: 'session_id', id: 'codex-session-1' }
    }
    const { transport, binding } = connectHiddenPane(
      DEAD_SESSION_ID,
      await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
      true
    )
    try {
      await flushAsyncTicks(20)
      expect(transport.connect).not.toHaveBeenCalled()
      expect(transport.attach).not.toHaveBeenCalled()
      expect(getState().sleepingAgentSessionsByPaneKey['tab-1:1']).toBe(note)
    } finally {
      binding.dispose()
    }
  })

  it.each([false, true])(
    'does not relaunch a numbered Linux quit conversation from status replay (late=$0)',
    async (late) => {
      await useLinuxPlatform()
      seedSplit(DEAD_SESSION_ID, sibling)
      const state = getState()
      const key = late ? 'tab-1:2' : 'tab-1:1'
      const note = seedNumberedQuit(key)
      const status = {
        agentType: 'codex',
        state: 'working',
        providerSession: { key: 'session_id', id: 'codex-session-1' }
      }
      if (!late) {
        state.sleepingAgentSessionsByPaneKey['tab-1:3'] = {
          ...note,
          paneKey: 'tab-1:3',
          providerSession: { key: 'session_id', id: 'other' }
        }
        state.agentStatusByPaneKey[PANE_KEY] = status
      }
      state.ptyIdsByTabId!['tab-1']!.push(DEAD_SESSION_ID)
      const { registerAgentStatusStartupSnapshot } =
        await import('@/hooks/ipc-events/agent-status-startup-snapshot')
      const snapshot = registerAgentStatusStartupSnapshot()
      if (!late) {
        snapshot.settle()
      }
      const { transport, binding } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        if (late) {
          await flushAsyncTicks(10)
          expect(transport.connect).not.toHaveBeenCalled()
          state.agentStatusByPaneKey[PANE_KEY] = status
          snapshot.settle()
        }
        await flushAsyncTicks(20)
        expect(transport.connect).not.toHaveBeenCalled()
        expect(transport.attach).not.toHaveBeenCalled()
        expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
        expect(state.sleepingAgentSessionsByPaneKey[key]).toBe(note)
      } finally {
        binding.dispose()
        snapshot.dispose()
      }
    }
  )

  it('an old numbered Linux quit alias does not suppress a newer stranded workspace wake', async () => {
    await useLinuxPlatform()
    seedSplit(null, null)
    const prior = seedNumberedQuit('tab-1:2')
    const key = makePaneKey('closed-tab', LEAF_2)
    const sleep = {
      ...prior,
      paneKey: key,
      tabId: 'closed-tab',
      origin: 'worktree-sleep',
      updatedAt: 2,
      capturedAt: 2
    }
    getState().sleepingAgentSessionsByPaneKey[key] = sleep
    const launcher = await import('@/lib/sleeping-agent-session-launch')
    const start = vi.spyOn(launcher, 'launchSleepingAgentSession').mockReturnValue(true)
    const { resumeSleepingAgentSessionsForWorktree } =
      await import('@/lib/resume-sleeping-agent-session')
    try {
      expect(resumeSleepingAgentSessionsForWorktree('wt-1')).toBe(1)
      expect(start).toHaveBeenCalledExactlyOnceWith(sleep, undefined)
      expect(getState().sleepingAgentSessionsByPaneKey['tab-1:2']).toBe(prior)
    } finally {
      start.mockRestore()
    }
  })

  it.each([false, true])(
    'keeps an independent shell in a split with another numbered Linux quit note (ambiguous=$0)',
    async (ambiguous) => {
      await useLinuxPlatform()
      seedSplit(null, null)
      const note = seedNumberedQuit('tab-1:1')
      if (ambiguous) {
        getState().sleepingAgentSessionsByPaneKey['tab-1:3'] = {
          ...note,
          paneKey: 'tab-1:3',
          providerSession: { key: 'session_id', id: 'other' }
        }
      }
      const { transport, binding } = connectHiddenPane(
        null,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(20)
        if (ORCA_LAYOUT_OWNER_IS_MAIN) {
          await expectWindowStartAskedMain(transport, PANE_KEY, getState())
        } else {
          expect(transport.connect).toHaveBeenCalledOnce()
          expect(transport.connect.mock.calls[0]?.[0]?.command).toBeUndefined()
        }
        expect(getState().sleepingAgentSessionsByPaneKey['tab-1:1']).toBe(note)
      } finally {
        binding.dispose()
      }
    }
  )

  it.each([
    { id: null, siblingId: null },
    { id: null, siblingId: sibling },
    { id: DEAD_SESSION_ID, siblingId: sibling },
    { id: DEAD_SESSION_ID, siblingId: DEAD_SESSION_ID }
  ])(
    'keeps a saved Linux split in history without borrowing another pane ($id, sibling=$siblingId)',
    async ({ id, siblingId }) => {
      await useLinuxPlatform()
      const snapshot = seedSplit(id, siblingId)
      const state = getState()
      const note = state.sleepingAgentSessionsByPaneKey[PANE_KEY]
      const { resumeSleepingAgentSessionsForWorktree } =
        await import('@/lib/resume-sleeping-agent-session')
      const launcher = await import('@/lib/sleeping-agent-session-launch')
      const start = vi.spyOn(launcher, 'launchSleepingAgentSession').mockReturnValue(true)
      try {
        expect(resumeSleepingAgentSessionsForWorktree('wt-1')).toBe(0)
        expect(start).not.toHaveBeenCalled()
      } finally {
        start.mockRestore()
      }
      setHostLiveness(false)
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        id,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        false
      )
      try {
        await flushAsyncTicks(15)
        isVisibleRef.current = true
        binding.noteVisibilityResume()
        await flushAsyncTicks(10)
        expect(transport.connect).not.toHaveBeenCalled()
        expect(transport.attach).not.toHaveBeenCalled()
        expectNoWindowStart(transport, state)
        expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
        expect(state.clearSleepingAgentSession).not.toHaveBeenCalled()
        expect(state.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(note)
        expect(snapshot.ptyIdsByLeafId?.[LEAF_1]).toBe(siblingId ?? undefined)
        if (!id || id === siblingId) {
          expect(window.api.pty.hasPty).not.toHaveBeenCalled()
        } else {
          expect(window.api.pty.hasPty).toHaveBeenCalledExactlyOnceWith(id)
        }
      } finally {
        binding.dispose()
      }
    }
  )

  it.each([false, true])(
    'checks only the saved leaf even if a sibling owns the tab-level terminal (eager=$0)',
    async (eager) => {
      await useLinuxPlatform()
      const snapshot = seedSplit(DEAD_SESSION_ID, sibling)
      const { getEagerPtyBufferHandle } = await import('./pty-dispatcher')
      const buffer = vi.mocked(getEagerPtyBufferHandle)
      if (eager) {
        getState().ptyIdsByTabId!['tab-1']!.push(DEAD_SESSION_ID)
        buffer.mockImplementation((id) =>
          id === DEAD_SESSION_ID ? { flush: () => '', dispose: () => {} } : undefined
        )
      }
      setHostLiveness(true)
      const { transport, binding } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(20)
        expect(window.api.pty.hasPty).toHaveBeenCalledExactlyOnceWith(DEAD_SESSION_ID)
        expect(transport.connect).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sessionId: DEAD_SESSION_ID,
            passiveRestore: {
              agent: 'codex',
              providerSession: { key: 'session_id', id: 'codex-session-1' }
            }
          })
        )
        expect(transport.connect.mock.calls[0]?.[0]).not.toHaveProperty('command')
        expect(snapshot.ptyIdsByLeafId?.[LEAF_1]).toBe(sibling)
      } finally {
        buffer.mockReset()
        binding.dispose()
      }
    }
  )

  it.each([true, false].flatMap((eager) => [null, sibling].map((hint) => ({ eager, hint }))))(
    'does not give an ordinary pane the saved sibling it mounts before (eager=$eager, stale hint=$hint)',
    async ({ eager, hint }) => {
      await useLinuxPlatform()
      const snapshot = seedSplit(null, sibling)
      const state = getState()
      const savedKey = makePaneKey('tab-1', LEAF_1)
      const saved = { ...state.sleepingAgentSessionsByPaneKey[PANE_KEY]!, paneKey: savedKey }
      state.sleepingAgentSessionsByPaneKey = { [savedKey]: saved }
      const { getEagerPtyBufferHandle } = await import('./pty-dispatcher')
      const buffer = vi.mocked(getEagerPtyBufferHandle)
      buffer.mockImplementation((id) =>
        eager && id === sibling ? { flush: () => '', dispose: () => {} } : undefined
      )
      const { transport, binding } = connectHiddenPane(
        hint,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true
      )
      try {
        await flushAsyncTicks(20)
        expect(transport.attach).not.toHaveBeenCalled()
        expect(transport.connect).toHaveBeenCalledOnce()
        expect(transport.connect.mock.calls[0]?.[0]?.sessionId).not.toBe(sibling)
        expect(transport.connect.mock.calls[0]?.[0]?.command).toBeUndefined()
        expect(snapshot.ptyIdsByLeafId?.[LEAF_1]).toBe(sibling)
        expect(state.sleepingAgentSessionsByPaneKey[savedKey]).toBe(saved)
      } finally {
        buffer.mockReset()
        binding.dispose()
      }
    }
  )

  it.each(
    ['tab', 'worktree'].flatMap((mismatch) =>
      [null, DEAD_SESSION_ID].map((id) => ({ mismatch, id }))
    )
  )('refuses a saved split with a stale $mismatch (terminal=$id)', async ({ mismatch, id }) => {
    await useLinuxPlatform()
    seedSplit(id, sibling)
    const state = getState()
    const note = state.sleepingAgentSessionsByPaneKey[PANE_KEY] as SleepingAgentSessionRecord
    if (mismatch === 'tab') {
      note.tabId = 'stale-tab'
    } else {
      state.worktreesByRepo['repo2'] = [
        { id: 'wt-2', repoId: 'repo2', path: '/tmp/wt-2', displayName: 'Old' }
      ]
      state.repos.push({ id: 'repo2', connectionId: null })
      note.worktreeId = 'wt-2'
    }
    const launcher = await import('@/lib/sleeping-agent-session-launch')
    const start = vi.spyOn(launcher, 'launchSleepingAgentSession').mockReturnValue(true)
    const { resumeSleepingAgentSessionsForWorktree } =
      await import('@/lib/resume-sleeping-agent-session')
    try {
      expect.soft(resumeSleepingAgentSessionsForWorktree(note.worktreeId)).toBe(0)
      expect.soft(start).not.toHaveBeenCalled()
    } finally {
      start.mockRestore()
    }
    setHostLiveness(true)
    const { transport, binding } = connectHiddenPane(
      id,
      await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
      true
    )
    try {
      await flushAsyncTicks(20)
      expect(transport.connect).not.toHaveBeenCalled()
      expect(transport.attach).not.toHaveBeenCalled()
      expect(window.api.pty.hasPty).not.toHaveBeenCalled()
      expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
      expect(state.clearSleepingAgentSession).not.toHaveBeenCalled()
      expect(state.sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(note)
    } finally {
      binding.dispose()
    }
  })

  it.each(['gone', 'owner changed', 'expired', 'exited'] as const)(
    'keeps saved Linux history if the positive probe is stale (%s)',
    async (race) => {
      await useLinuxPlatform()
      seedSleepingPane(DEAD_SESSION_ID)
      const original = getState().sleepingAgentSessionsByPaneKey[PANE_KEY]!
      setHostLiveness(true)
      const pane = createPane(2)
      const { transport, binding, isVisibleRef } = connectHiddenPane(
        DEAD_SESSION_ID,
        await vi.importMock<PtyConnectionAgentTitleMocks>('@/lib/agent-status'),
        true,
        pane
      )
      if (race === 'owner changed') {
        transport.connect.mockRejectedValueOnce(new Error('terminal_pane_owner_changed'))
      } else if (race === 'gone') {
        transport.connect.mockResolvedValueOnce(undefined)
      } else {
        transport.connect.mockResolvedValueOnce({
          id: DEAD_SESSION_ID,
          ...(race === 'expired' ? { sessionExpired: true } : { exitedBeforeAttach: true })
        })
      }
      try {
        await flushAsyncTicks(15)
        isVisibleRef.current = true
        binding.noteVisibilityResume()
        await flushAsyncTicks(10)
        expect(transport.connect).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sessionId: DEAD_SESSION_ID,
            passiveRestore: {
              agent: 'codex',
              providerSession: { key: 'session_id', id: 'codex-session-1' }
            }
          })
        )
        expect(transport.connect.mock.calls[0]?.[0]).not.toHaveProperty('command')
        expect(pane.terminal.options.disableStdin).toBe(true)
        expect(transport.abandonPreconnectInput).toHaveBeenCalledOnce()
        expect(getState().sleepingAgentSessionsByPaneKey[PANE_KEY]).toBe(original)
        expect(getState().tabsByWorktree['wt-1']![0]!.ptyId).toBe(DEAD_SESSION_ID)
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
}
