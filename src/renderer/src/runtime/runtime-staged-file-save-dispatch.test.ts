import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  FILE_MUTATION_OWNERSHIP_RUNTIME_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION
} from '../../../shared/protocol-version'
import {
  STAGED_FILE_SAVE_METHODS,
  STAGED_FILE_SAVE_RUNTIME_CAPABILITY
} from '../../../shared/staged-file-save'
import {
  beginEditorPathMove,
  settleEditorPathMove
} from '@/components/editor/editor-path-move-inflight'
import {
  assertEditorSavePathNotMoving,
  EDITOR_MOVE_SAVE_MESSAGE
} from '@/components/editor/save/queue/editor-save-disk-precondition'
import { setRuntimeEnvironmentConnectionGenerationForTests } from '@/store/slices/runtime-status-connection-generation'
import { RuntimeConnectionChangedError } from './runtime-file-mutation-rpc'
import { clearRuntimeCompatibilityCache } from './runtime-rpc-client'
import { writeRemoteFileStaged } from './runtime-staged-file-save'

const target = { kind: 'environment' as const, environmentId: 'staged-save-fixture' }
const worktreeId = 'safe-workspace'
const filePath = '/workspace/notes.txt'
const operationId = 'test-active-path-move'
const status = {
  runtimeId: 'test-runtime',
  runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
  capabilities: [FILE_MUTATION_OWNERSHIP_RUNTIME_CAPABILITY, STAGED_FILE_SAVE_RUNTIME_CAPABILITY]
}
const params = { worktree: worktreeId, relativePath: 'notes.txt' }
const precondition = { expectedSignature: 'known-baseline', allowMissing: true }

beforeEach(() => {
  clearRuntimeCompatibilityCache(target.environmentId)
  setRuntimeEnvironmentConnectionGenerationForTests(target.environmentId, 0)
})
afterEach(() => {
  settleEditorPathMove(operationId)
  clearRuntimeCompatibilityCache(target.environmentId)
  setRuntimeEnvironmentConnectionGenerationForTests(target.environmentId, 0)
  vi.unstubAllGlobals()
})

/** Only the preload transport is fake; staging and the final RPC compatibility await are real. */
function holdCommitCompatibility() {
  const compatibilityWaiting = Promise.withResolvers<void>()
  const releaseCompatibility = Promise.withResolvers<void>()
  const writes: { method: string; params: unknown }[] = []
  let commitNeedsStatus = false
  const success = (result: unknown) => ({
    id: 'fixture-reply',
    ok: true,
    result,
    _meta: { runtimeId: status.runtimeId }
  })
  const call = async ({
    selector,
    method,
    params: requestParams
  }: {
    selector: string
    method: string
    params: unknown
  }) => {
    expect(selector).toBe(target.environmentId)
    if (method === 'status.get') {
      if (commitNeedsStatus) {
        compatibilityWaiting.resolve()
        await releaseCompatibility.promise
      }
      return success(status)
    }
    writes.push({ method, params: requestParams })
    if (method === STAGED_FILE_SAVE_METHODS.begin) {
      return success({ saveId: 'private-test-stage' })
    }
    if (method === STAGED_FILE_SAVE_METHODS.chunk) {
      // A host status refresh can retire the cache without changing the connected peer.
      clearRuntimeCompatibilityCache(target.environmentId)
      commitNeedsStatus = true
    }
    return success({ ok: true })
  }
  vi.stubGlobal('window', { api: { runtimeEnvironments: { call } } })
  const guard = vi.fn(() =>
    assertEditorSavePathNotMoving({ target, worktreeId, worktreePath: '/workspace' }, filePath)
  )
  const save = writeRemoteFileStaged(
    target,
    params,
    'new test text',
    precondition,
    () => new Error('Unexpected unsupported staged write'),
    guard
  )
  return { compatibilityWaiting, releaseCompatibility, writes, guard, save }
}

it('does not dispatch commit when the old path starts moving during its compatibility check', async () => {
  const { compatibilityWaiting, releaseCompatibility, writes, guard, save } =
    holdCommitCompatibility()
  await compatibilityWaiting.promise
  expect(writes.map(({ method }) => method)).toEqual([
    STAGED_FILE_SAVE_METHODS.begin,
    STAGED_FILE_SAVE_METHODS.chunk
  ])
  beginEditorPathMove({
    operationId,
    worktreeId,
    runtimeEnvironmentId: target.environmentId,
    sourcePaths: [filePath]
  })
  releaseCompatibility.resolve()
  await expect(save).rejects.toThrow(EDITOR_MOVE_SAVE_MESSAGE)
  await vi.waitFor(() =>
    expect(writes.map(({ method }) => method)).toEqual([
      STAGED_FILE_SAVE_METHODS.begin,
      STAGED_FILE_SAVE_METHODS.chunk,
      STAGED_FILE_SAVE_METHODS.abort
    ])
  )
  expect(writes.at(-1)?.params).toEqual({ saveId: 'private-test-stage' })
  expect(guard).toHaveBeenCalledOnce()
})

it('retains the commit disk condition when the original path is still current', async () => {
  const { compatibilityWaiting, releaseCompatibility, writes, guard, save } =
    holdCommitCompatibility()
  await compatibilityWaiting.promise
  releaseCompatibility.resolve()
  await expect(save).resolves.toEqual({ ok: true })
  expect(writes.map(({ method }) => method)).toEqual([
    STAGED_FILE_SAVE_METHODS.begin,
    STAGED_FILE_SAVE_METHODS.chunk,
    STAGED_FILE_SAVE_METHODS.commit
  ])
  expect(writes.at(-1)?.params).toEqual({
    saveId: 'private-test-stage',
    diskPrecondition: precondition
  })
  expect(guard).toHaveBeenCalledOnce()
})

it('never calls the editor guard or dispatches commit to a replacement connection', async () => {
  const { compatibilityWaiting, releaseCompatibility, writes, guard, save } =
    holdCommitCompatibility()
  await compatibilityWaiting.promise
  setRuntimeEnvironmentConnectionGenerationForTests(target.environmentId, 1)
  releaseCompatibility.resolve()
  await expect(save).rejects.toBeInstanceOf(RuntimeConnectionChangedError)
  expect(writes.map(({ method }) => method)).toEqual([
    STAGED_FILE_SAVE_METHODS.begin,
    STAGED_FILE_SAVE_METHODS.chunk
  ])
  expect(guard).not.toHaveBeenCalled()
})
