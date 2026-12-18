// @vitest-environment happy-dom

import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { appApi } from '../../../preload/api/app-bridge'
import { sessionApi } from '../../../preload/api/session-bridge'
import { registerRendererShutdownCheckpointHandler } from '../../../main/ipc/renderer-shutdown-checkpoint'
import { fixture } from '../../../main/persistence/loading-store/profile-state-delayed-authority-fixture'
import { getDiskBaselineSignature } from '../../../shared/disk-baseline-signature'
import { buildHydratedEditorSessionState } from '../store/slices/editor/actions/hydrated-editor-session-state'
import type { WorkspaceSessionPatch } from '../../../shared/workspace-session/workspace-session-state-types'
import { useAppSessionPersistence } from './use-app-session-persistence'
import type { ShutdownCheckpointStageArgs } from './shutdown-checkpoint-persist'

type StageEvent = { returnValue?: { ok: boolean; error?: string } }

const ipc = vi.hoisted(() => ({
  on: vi.fn<
    (
      channel: string,
      listener: (event: StageEvent, args: ShutdownCheckpointStageArgs) => void
    ) => void
  >(),
  handle: vi.fn<(channel: string, listener: () => Promise<{ ok: boolean }>) => void>(),
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
  sendSync:
    vi.fn<(channel: string, args: ShutdownCheckpointStageArgs) => StageEvent['returnValue']>()
}))
vi.mock('electron', () => ({ ipcMain: ipc, ipcRenderer: ipc }))
vi.mock('../../../main/telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../../main/telemetry/cohort-classifier', () => ({
  getCohortAtEmit: () => ({ nth_repo_added: 2 })
}))
vi.mock('../../../main/ssh/config/ssh-config-parser', () => ({
  loadUserSshConfig: () => ({ hosts: [] }),
  sshConfigHostsToTargets: () => []
}))

const retiredA = 'project-A::/fixture/retired-A'
const liveB = 'project-B::/fixture/live-B'
const fileB = '/fixture/live-B/readme.txt'

function parked(content: string) {
  return {
    [retiredA]: [
      {
        filePath: '/fixture/retired-A/draft.txt',
        relativePath: 'draft.txt',
        repoId: 'project-A',
        worktreeRoot: '/fixture/retired-A',
        worktreeInstanceId: 'historical-A',
        dirtyDraftContent: content,
        lastKnownDiskSignature: getDiskBaselineSignature('old disk baseline\n')
      }
    ]
  }
}

function AppPersistence() {
  useAppSessionPersistence()
  return null
}

async function connectFixture() {
  const result = await fixture()
  const { store } = result
  registerRendererShutdownCheckpointHandler(store)
  const stage = ipc.on.mock.calls.find(([name]) => name === 'app:stage-before-unload-sync')?.[1]
  const awaitCheckpoint = ipc.handle.mock.calls.find(
    ([name]) => name === 'app:await-before-unload-checkpoint'
  )?.[1]
  if (!stage || !awaitCheckpoint) {
    throw new Error('Production shutdown IPC was not registered')
  }
  const partial = vi.fn(async (patch: WorkspaceSessionPatch, hostId?: string | null) => {
    store.patchWorkspaceSession(patch, hostId)
  })
  ipc.sendSync.mockImplementation((channel, args) => {
    expect(channel).toBe('app:stage-before-unload-sync')
    const event: StageEvent = {}
    stage(event, args)
    return event.returnValue
  })
  ipc.invoke.mockImplementation(async (channel, ...args) => {
    switch (channel) {
      case 'session:patch':
        return partial(args[0] as WorkspaceSessionPatch, args[1] as string | null | undefined)
      case 'app:await-before-unload-checkpoint':
        return awaitCheckpoint()
      case 'app:relaunch':
        // Test-only transport sink; no application or process relaunches.
        return true
      default:
        throw new Error(`Unexpected fixture IPC: ${channel}`)
    }
  })
  vi.stubGlobal('api', {
    app: appApi,
    session: sessionApi,
    ui: { onWindowCloseRequested: () => () => {} }
  })
  return { ...result, partial }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  ipc.on.mockReset()
  ipc.handle.mockReset()
  ipc.invoke.mockReset()
  ipc.sendSync.mockReset()
  useAppStore.setState(useAppStore.getInitialState(), true)
})

it('persists an absent A recovery copy in a mixed sparse and durable checkpoint with live B', async () => {
  const { store, readState, partial } = await connectFixture()
  const latest = parked('newest recovery copy for missing A')
  useAppStore.setState({
    workspaceSessionReady: true,
    hydrationSucceeded: true,
    activeWorktreeId: liveB,
    openFiles: [
      {
        id: fileB,
        filePath: fileB,
        relativePath: 'readme.txt',
        worktreeId: liveB,
        language: 'plaintext',
        mode: 'edit',
        isDirty: false
      }
    ]
  })

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  render(<AppPersistence />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(175)
  })
  partial.mockClear()
  act(() => useAppStore.setState({ parkedLocalUnstagedDiffDrafts: latest }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(175)
  })
  vi.useRealTimers()
  expect(partial).toHaveBeenCalledTimes(1)
  expect(partial.mock.calls[0]?.[0]).toMatchObject({
    localUnstagedDiffDraftsByWorktree: latest,
    openFilesByWorktree: { [liveB]: [expect.objectContaining({ filePath: fileB })] }
  })
  expect(partial.mock.calls[0]?.[0].openFilesByWorktree?.[retiredA]).toBeUndefined()
  expect(store.getWorkspaceSession().localUnstagedDiffDraftsByWorktree).toEqual(latest)
  await act(async () => appApi.relaunch())
  expect(ipc.invoke.mock.calls.map(([channel]) => channel)).toContain(
    'app:await-before-unload-checkpoint'
  )
  expect(ipc.invoke.mock.calls.map(([channel]) => channel)).toContain('app:relaunch')
  const fromDisk = readState().workspaceSession
  expect(fromDisk.localUnstagedDiffDraftsByWorktree).toEqual(latest)
  const cold = buildHydratedEditorSessionState(fromDisk, new Set([liveB]), liveB).state
  expect(cold.parkedLocalUnstagedDiffDrafts).toEqual(latest)
  expect(cold.openFiles).toMatchObject([{ filePath: fileB, mode: 'edit' }])
  expect(cold.editorDrafts).toEqual({})
})

it('never restarts on stale durable copies after two full refusal attempts and a failed parked patch', async () => {
  const { store, readState, partial } = await connectFixture()
  const prior = parked('older durable A')
  const newest = parked('newer A not yet durable')
  store.patchWorkspaceSession({ localUnstagedDiffDraftsByWorktree: prior })
  await store.flushPendingOrThrowAsync()
  const checkpoint = vi.spyOn(store, 'stageWorkspaceSessionBeforeUnload')
  checkpoint.mockImplementationOnce(() => {
    throw new Error('fixture refused full stage 1')
  })
  checkpoint.mockImplementationOnce(() => {
    throw new Error('fixture refused full stage 2')
  })
  useAppStore.setState({ workspaceSessionReady: true, hydrationSucceeded: true })
  const heldDelivery = Promise.withResolvers<void>()
  partial.mockImplementationOnce(async () => heldDelivery.promise)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  render(<AppPersistence />)
  act(() => useAppStore.setState({ parkedLocalUnstagedDiffDrafts: newest }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(175)
  })
  vi.useRealTimers()
  expect(partial).toHaveBeenCalledTimes(1)
  expect(partial.mock.calls[0]?.[0].localUnstagedDiffDraftsByWorktree).toEqual(newest)
  expect(useAppStore.getState().openFiles).toEqual([])
  expect(readState().workspaceSession.localUnstagedDiffDraftsByWorktree).toEqual(prior)

  let first: string | undefined
  let second: string | undefined
  try {
    await act(async () => {
      first = await appApi.relaunch().then(
        () => undefined,
        (error: Error) => error.message
      )
    })
    await act(async () => {
      heldDelivery.reject(new Error('fixture latest patch failed'))
    })
    await act(async () => {
      second = await appApi.relaunch().then(
        () => undefined,
        (error: Error) => error.message
      )
    })
  } finally {
    // Do not leave a deferred fixture write running if setup or a later assertion fails.
    heldDelivery.resolve()
  }
  expect(first).toContain('fixture refused full stage 1')
  expect(second).toContain('fixture refused full stage 2')
  expect(ipc.sendSync.mock.calls.map(([, args]) => args.sessions.length)).toEqual([1, 1])
  expect(ipc.invoke.mock.calls.map(([channel]) => channel)).not.toContain(
    'app:await-before-unload-checkpoint'
  )
  expect(ipc.invoke.mock.calls.map(([channel]) => channel)).not.toContain('app:relaunch')
  expect(readState().workspaceSession.localUnstagedDiffDraftsByWorktree).toEqual(prior)
  expect(useAppStore.getState().parkedLocalUnstagedDiffDrafts).toEqual(newest)

  // A later admitted full stage must actually write the latest copy, not veto all restarts.
  await act(async () => appApi.relaunch())
  expect(ipc.sendSync.mock.calls.map(([, args]) => args.sessions.length)).toEqual([1, 1, 1])
  expect(readState().workspaceSession.localUnstagedDiffDraftsByWorktree).toEqual(newest)
})

it('preserves the existing bounded fallback when there is no copy or dirty file to protect', async () => {
  const { store } = await connectFixture()
  const stage = vi.spyOn(store, 'stageWorkspaceSessionBeforeUnload')
  stage.mockImplementationOnce(() => {
    throw new Error('fixture refused full stage')
  })
  stage.mockImplementationOnce(() => {
    throw new Error('fixture refused full stage')
  })
  useAppStore.setState({ workspaceSessionReady: true, hydrationSucceeded: true })
  render(<AppPersistence />)

  await expect(appApi.relaunch()).rejects.toThrow('fixture refused full stage')
  await expect(appApi.relaunch()).resolves.toBe(true)

  expect(ipc.sendSync.mock.calls.map(([, args]) => args.sessions.length)).toEqual([1, 1, 0])
  expect(ipc.invoke.mock.calls.map(([channel]) => channel)).toContain('app:relaunch')
})

it('cannot report a successful UI-only stage when workspace recovery is not ready', async () => {
  await connectFixture()
  useAppStore.setState({
    workspaceSessionReady: false,
    hydrationSucceeded: false,
    parkedLocalUnstagedDiffDrafts: parked('copy waiting for a session')
  })
  render(<AppPersistence />)

  await expect(appApi.relaunch()).rejects.toThrow('Recovered editor drafts cannot be checkpointed')

  expect(ipc.sendSync).not.toHaveBeenCalled()
  expect(ipc.invoke).not.toHaveBeenCalled()
})
