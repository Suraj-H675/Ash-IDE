// @vitest-environment happy-dom

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceSessionPatch } from '../../../../shared/workspace-session/workspace-session-state-types'
import { useAppSessionPersistence } from '@/app-shell/use-app-session-persistence'
import { useAppStore } from '@/store'
import { openTestFileInWorkspace } from './ash-external-change-real-file.test-fixture'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'

const original = 'real original file\n'
const id = 'session-draft-fixture'
const debounceMs = 150

describe('desktop recovery of editor drafts while a workspace session patch is outstanding', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ash-draft-session-'))
    path = join(dir, 'notes.txt')
    await writeFile(path, original)
    openTestFileInWorkspace({ id, path, dir, baseline: original })
    useAppStore.setState({ workspaceSessionReady: true, hydrationSucceeded: true })
    vi.useFakeTimers()
  })

  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    useAppStore.setState(useAppStore.getInitialState(), true)
    await rm(dir, { recursive: true, force: true })
  })

  async function holdFirstSessionPatch() {
    const held = Promise.withResolvers<void>()
    const patch = vi.fn<(payload: WorkspaceSessionPatch) => Promise<void>>()
    patch.mockImplementationOnce(() => held.promise).mockResolvedValue(undefined)
    vi.stubGlobal('api', { session: { patch }, ui: { onWindowCloseRequested: () => () => {} } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { result } = renderHook(() => {
      useAppSessionPersistence()
      return useEditorContentChangeHandler({
        fileContents: { [id]: { content: original, isBinary: false } },
        diffContents: {}
      })
    })
    const input = (content: string): void => {
      const file = useAppStore.getState().openFiles.find((candidate) => candidate.id === id)
      expect(file).toBeDefined()
      act(() => result.current(file ?? null, content))
    }
    input('first draft')
    await vi.advanceTimersByTimeAsync(debounceMs)
    expect(patch).toHaveBeenCalledTimes(1)
    const persistedFile = (index: number) =>
      patch.mock.calls[index]?.[0].openFilesByWorktree?.['wt-1']?.[0]
    expect(persistedFile(0)).toMatchObject({ filePath: path, dirtyDraftContent: 'first draft' })
    return { held, input, patch, persistedFile, warn }
  }

  it('submits the latest real editor draft after an older write is rejected without another input', async () => {
    const { held, input, patch, persistedFile, warn } = await holdFirstSessionPatch()
    input('intermediate draft')
    input('latest draft')
    await vi.advanceTimersByTimeAsync(debounceMs)
    expect(patch).toHaveBeenCalledTimes(1)

    const failure = new Error('first session patch refused')
    held.reject(failure)
    await vi.advanceTimersByTimeAsync(debounceMs + 1)
    expect(warn).toHaveBeenCalledExactlyOnceWith('[session] Session patch failed:', failure)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(persistedFile(1)).toMatchObject({ filePath: path, dirtyDraftContent: 'latest draft' })
    expect(await readFile(path, 'utf8')).toBe(original)
  })

  it('does not re-send quiet rejected writes or let unrelated store notifications earn a retry', async () => {
    const { held, input, patch, persistedFile } = await holdFirstSessionPatch()
    useAppStore.setState({})
    held.reject(new Error('session bridge unavailable'))
    await vi.advanceTimersByTimeAsync(debounceMs * 5)
    expect(patch).toHaveBeenCalledTimes(1)

    patch.mockRejectedValueOnce(new Error('session bridge still unavailable'))
    input('fresh input')
    await vi.advanceTimersByTimeAsync(debounceMs * 5)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(persistedFile(1)?.dirtyDraftContent).toBe('fresh input')
  })

  it('queues an actual Undo to disk contents instead of writing an obsolete draft', async () => {
    const { held, input, patch, persistedFile } = await holdFirstSessionPatch()
    input(original)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
    held.reject(new Error('first session patch refused'))
    await vi.advanceTimersByTimeAsync(debounceMs + 1)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(persistedFile(1)?.filePath).toBe(path)
    expect(persistedFile(1)).not.toHaveProperty('dirtyDraftContent')
  })

  it('also serializes a newer draft after a successful first patch', async () => {
    const { held, input, patch, persistedFile } = await holdFirstSessionPatch()
    input('queued after success')
    held.resolve()
    await vi.advanceTimersByTimeAsync(debounceMs + 1)
    expect(patch).toHaveBeenCalledTimes(2)
    expect(persistedFile(1)?.dirtyDraftContent).toBe('queued after success')
  })
})
