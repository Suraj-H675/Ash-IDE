import { expect, it, vi } from 'vitest'
import { getDiskBaselineSignature } from '../../../shared/disk-baseline-signature'
import type {
  LocalUnstagedDiffDraft,
  PersistedOpenFile,
  WorkspaceSessionState
} from '../../../shared/workspace-session/workspace-session-state-types'
import { registerRendererShutdownCheckpointHandler } from '../../ipc/renderer-shutdown-checkpoint'
import { fixture, withReopenedProfileStore } from './profile-state-delayed-authority-fixture'

const ipc = vi.hoisted(() => ({
  on: vi.fn<
    (
      channel: string,
      callback: (
        event: { returnValue?: unknown },
        args: { sessions: { state: WorkspaceSessionState }[]; ui: object }
      ) => void
    ) => void
  >(),
  handle: vi.fn<(channel: string, callback: () => Promise<{ ok: boolean }>) => void>()
}))
vi.mock('electron', () => ({ ipcMain: ipc }))

vi.mock('../../telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../telemetry/cohort-classifier', () => ({
  getCohortAtEmit: () => ({ nth_repo_added: 2 })
}))
vi.mock('../../ssh/config/ssh-config-parser', () => ({
  loadUserSshConfig: () => ({ hosts: [] }),
  sshConfigHostsToTargets: () => []
}))

it('round trips a local unstaged Diff separately from the same file’s Source draft', async () => {
  const { store, readState } = await fixture()
  const worktreeId = 'repo-local::/fixture/local'
  const filePath = '/fixture/local/notes.txt'
  const relativePath = 'notes.txt'
  const lastKnownDiskSignature = getDiskBaselineSignature('old disk\n')
  const diff: LocalUnstagedDiffDraft = {
    filePath,
    relativePath,
    repoId: 'repo-local',
    worktreeRoot: '/fixture/local',
    dirtyDraftContent: 'different Diff text\n',
    lastKnownDiskSignature
  }
  const source: PersistedOpenFile = {
    filePath,
    relativePath,
    worktreeId,
    language: 'plaintext',
    dirtyDraftContent: 'Source text\n',
    lastKnownDiskSignature
  }
  store.patchWorkspaceSession({
    localUnstagedDiffDraftsByWorktree: { [worktreeId]: [diff] },
    openFilesByWorktree: { [worktreeId]: [source] }
  })
  store.patchWorkspaceSession({ browserUrlHistory: [] })
  await store.flushPendingOrThrowAsync()
  const persisted = readState()
  expect(persisted.workspaceSession.localUnstagedDiffDraftsByWorktree).toEqual({
    [worktreeId]: [diff]
  })
  await withReopenedProfileStore(persisted, 'reopened-diff-drafts.json', (coldStore) => {
    expect(coldStore.getWorkspaceSession()).toMatchObject({
      openFilesByWorktree: { [worktreeId]: [source] },
      localUnstagedDiffDraftsByWorktree: { [worktreeId]: [diff] }
    })
  })
  // An explicit empty patch after Save/Discard clears only the recovery map.
  store.patchWorkspaceSession({ localUnstagedDiffDraftsByWorktree: {} })
  await store.flushPendingOrThrowAsync()
  const after = readState().workspaceSession
  expect(after.localUnstagedDiffDraftsByWorktree).toEqual({})
  expect(after.openFilesByWorktree[worktreeId]).toEqual([source])
})

it('rejects the real shutdown durability acknowledgment when a staged local Diff draft cannot be written', async () => {
  const { store, authority, readState } = await fixture()
  const worktreeId = 'repo-local::/fixture/local'
  const draft = {
    repoId: 'repo-local',
    worktreeRoot: '/fixture/local',
    worktreeInstanceId: 'checkout-instance',
    relativePath: 'notes.txt',
    filePath: '/fixture/local/notes.txt',
    dirtyDraftContent: 'not on disk until the durable join succeeds',
    lastKnownDiskSignature: getDiskBaselineSignature('old disk')
  }
  const state: WorkspaceSessionState = {
    ...store.getWorkspaceSession(),
    localUnstagedDiffDraftsByWorktree: { [worktreeId]: [draft] }
  }
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  registerRendererShutdownCheckpointHandler(store)
  const stage = ipc.on.mock.calls.find(([name]) => name === 'app:stage-before-unload-sync')?.[1]
  const awaitCheckpoint = ipc.handle.mock.calls.find(
    ([name]) => name === 'app:await-before-unload-checkpoint'
  )?.[1]
  if (!stage || !awaitCheckpoint) {
    throw new Error('Production checkpoint handlers did not register')
  }
  const event: { returnValue?: unknown } = {}
  authority.failNextWrite()
  stage(event, { sessions: [{ state }], ui: {} })
  expect(event.returnValue).toEqual({ ok: true })
  await expect(awaitCheckpoint()).resolves.toEqual({ ok: false })
  expect(report).toHaveBeenCalledWith(
    '[app] Failed to persist staged renderer state:',
    expect.any(Error)
  )
  expect(
    readState().workspaceSession.localUnstagedDiffDraftsByWorktree?.[worktreeId]
  ).toBeUndefined()
})
