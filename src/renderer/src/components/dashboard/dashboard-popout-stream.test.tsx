// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useDashboardPopoutBridge } from './useDashboardPopoutBridge'

const { subscribeChanges, release } = vi.hoisted(() => ({
  subscribeChanges: vi.fn(() => () => {}),
  release: vi.fn()
}))

vi.mock('@/store', () => ({
  useAppStore: {
    getState: () => ({ subscribeAgentStatusChanges: subscribeChanges }),
    subscribe: () => () => {}
  }
}))

vi.mock('@/runtime/structured-chat-name-observation', () => ({
  subscribeStructuredChatTabNames: () => () => {},
  getStructuredChatTabNames: () => ({})
}))

vi.mock('@/lib/host-chat-program', () => ({ subscribeChatProgramFacts: () => () => {} }))
vi.mock('@/lib/agent-launch-route-input', () => ({ selectAgentLaunchRouteView: () => ({}) }))
vi.mock('./reveal-dashboard-agent', () => ({ revealDashboardAgent: vi.fn() }))
vi.mock('./worktree-agent-rows-cache', () => ({ createWorktreeAgentRowsCache: () => ({}) }))
vi.mock('./dashboard-chat-program-acquisition', () => ({
  createDashboardChatProgramHolds: () => ({ reconcile: vi.fn(), release })
}))
vi.mock('./build-dashboard-snapshot', () => ({
  buildDashboardSnapshot: () => ({ generatedAt: 1, cards: [] })
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function mountDashboardPublisher() {
  let finishRecovery: (streamId: number | null) => void = () => {}
  const recovery = new Promise<number | null>((resolve) => {
    finishRecovery = resolve
  })
  let notifyStream: (streamId: number | null) => void = () => {}
  let requestSnapshot: () => void = () => {}
  const publish = vi.fn(async () => {})
  vi.stubGlobal('api', {
    dashboard: {
      onRevealAgent: () => () => {},
      onPopoutStreamChanged: (notify: typeof notifyStream) => {
        notifyStream = notify
        return () => {}
      },
      onSnapshotRequested: (request: typeof requestSnapshot) => {
        requestSnapshot = request
        return () => {}
      },
      getPopoutStreamId: () => recovery,
      publishSnapshot: publish
    }
  })

  renderHook(() => useDashboardPopoutBridge(true))
  return { notifyStream, finishRecovery, publish, requestSnapshot }
}

it('does not resume publishing after a close overtakes startup recovery', async () => {
  const { notifyStream, finishRecovery, publish } = mountDashboardPublisher()
  // Close arrives while the startup query describes the previous, still-open window.
  act(() => notifyStream(null))
  await act(async () => finishRecovery(101))
  expect(publish).not.toHaveBeenCalled()
  expect(subscribeChanges).not.toHaveBeenCalled()

  act(() => notifyStream(202))
  expect(publish).toHaveBeenCalledExactlyOnceWith({ generatedAt: 1, cards: [] }, 202)
  expect(subscribeChanges).toHaveBeenCalledOnce()
})

it('recovers an unchanged open stream, then publishes only to its replacement', async () => {
  const { notifyStream, finishRecovery, publish, requestSnapshot } = mountDashboardPublisher()
  await act(async () => finishRecovery(101))
  expect(publish).toHaveBeenCalledExactlyOnceWith({ generatedAt: 1, cards: [] }, 101)

  act(() => notifyStream(null))
  act(requestSnapshot)
  expect(release).toHaveBeenCalledOnce()
  expect(publish).toHaveBeenCalledOnce()

  act(() => notifyStream(202))
  act(requestSnapshot)
  expect(publish.mock.calls).toEqual([
    [{ generatedAt: 1, cards: [] }, 101],
    [{ generatedAt: 1, cards: [] }, 202],
    [{ generatedAt: 1, cards: [] }, 202]
  ])
})
