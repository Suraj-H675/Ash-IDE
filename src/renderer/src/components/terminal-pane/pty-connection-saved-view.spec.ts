import { expect, it, vi } from 'vitest'
import type { StoreState } from './pty-connection-test-store-state'
import { createPane, type MockPane, type MockTransport } from './pty-connection-test-pane-fixtures'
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
  seedSleepingPane: (id: string) => void
  setHostLiveness: (live: boolean) => void
  advertiseSavedTerminal: () => Promise<void>
  deadSessionId: string
  paneKey: string
  connectHiddenPane: (
    id: string,
    mocks: PtyConnectionAgentTitleMocks,
    visible: boolean,
    pane?: MockPane
  ) => {
    transport: MockTransport
    binding: { dispose: () => void; noteVisibilityResume: () => void }
    isVisibleRef: { current: boolean }
  }
}): void {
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
