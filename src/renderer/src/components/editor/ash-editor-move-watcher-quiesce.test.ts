// @vitest-environment happy-dom

import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  buildEditorExternalWatchEventHandler,
  EXTERNAL_MUTATION_DEBOUNCE_MS
} from '@/hooks/editor-external-watch-event-reconciliation'
import { executeOpenEditorPathMove } from '@/lib/execute-open-editor-path-move'
import { useAppStore } from '@/store'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import type { FileWriteDiskPrecondition } from '../../../../shared/file-write-disk-precondition'
import { readLocalFileContent } from '../../../../main/ipc/filesystem/filesystem-file-content-inspection'
import { writeLocalTextFileWithDiskPrecondition } from '../../../../main/ipc/filesystem/local-disk-write-precondition'
import {
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './ash-external-change-real-file.test-fixture'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { requestEditorFileSave } from './autosave/editor-autosave'
import {
  __clearEditorPathMovesForTests,
  hasActiveEditorPathMoves
} from './editor-path-move-inflight'
import {
  registerEditorFrameFlush,
  registerPendingEditorFlush
} from './save/flush/editor-pending-flush'

const id = 'moving-editor'
const disk = 'saved text\n'
const draft = 'unsaved text\n'
let root: string
let from: string
let to: string
let watcher: ReturnType<typeof buildEditorExternalWatchEventHandler>
let detachAutosave: () => void
const bridgeRename = vi.fn(async ({ oldPath, newPath }: { oldPath: string; newPath: string }) => {
  expect(oldPath).toBe(from)
  expect(newPath).toBe(to)
  await rename(oldPath, newPath)
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ash-editor-move-watch-'))
  from = join(root, 'notes.txt')
  to = join(root, 'moved.txt')
  await writeFile(from, disk)
  openTestFileInWorkspace({ id, dir: root, path: from, baseline: disk })
  useAppStore.setState({ settings: createGlobalSettingsFixture({ editorAutoSave: false }) })
  useAppStore.getState().setEditorDraft(id, draft)
  useAppStore.getState().markFileDirty(id, true)
  installFixtureFileBridge(from, () => {
    throw new Error('This fixture must not write through autosave')
  })
  Object.assign(window.api.fs, { rename: bridgeRename })
  detachAutosave = attachEditorAutosaveController(useAppStore)
  watcher = buildEditorExternalWatchEventHandler(() => ({
    worktreeId: 'wt-1',
    worktreePath: root,
    connectionId: undefined,
    runtimeEnvironmentId: null
  }))
  vi.useFakeTimers()
})

afterEach(async () => {
  watcher?.dispose()
  detachAutosave?.()
  __clearEditorPathMovesForTests()
  useAppStore.setState(useAppStore.getInitialState(), true)
  Reflect.deleteProperty(window, 'api')
  bridgeRename.mockClear()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

function moveOpenFile(): Promise<void> {
  return executeOpenEditorPathMove({
    context: { target: { kind: 'local' }, worktreeId: 'wt-1', worktreePath: root },
    worktreeId: 'wt-1',
    worktreePath: root,
    fromPath: from,
    toPath: to
  })
}

async function deliverSourceDelete(): Promise<void> {
  watcher.handleFsChanged({
    worktreePath: root,
    events: [{ kind: 'delete', absolutePath: from }]
  })
  await vi.advanceTimersByTimeAsync(EXTERNAL_MUTATION_DEBOUNCE_MS)
}

async function deleteOutsideEditor(): Promise<void> {
  await rm(from)
  await deliverSourceDelete()
}

function expectDeletedWithDraft(): void {
  const state = useAppStore.getState()
  expect(state.openFiles.find((tab) => tab.id === id)?.externalMutation).toBe('deleted')
  expect(state.editorDrafts[id]).toBe(draft)
}

it('reports a later external delete after a file move is refused during editor flush', async () => {
  const unregister = registerPendingEditorFlush(id, () => {
    throw new Error('Could not flush pending edits')
  })
  try {
    await expect(moveOpenFile()).rejects.toThrow('Could not flush pending edits')
    expect(bridgeRename).not.toHaveBeenCalled()
    await deleteOutsideEditor()
    expectDeletedWithDraft()
    expect(hasActiveEditorPathMoves()).toBe(false)
  } finally {
    unregister()
  }
})

it('does not mistake an external delete for its own move while waiting to flush', async () => {
  const quiesceStarted = Promise.withResolvers<void>()
  const quiesceRelease = Promise.withResolvers<boolean>()
  const unregister = registerEditorFrameFlush(id, () => {
    quiesceStarted.resolve()
    return quiesceRelease.promise
  })
  const moving = moveOpenFile()
  try {
    await quiesceStarted.promise
    expect(bridgeRename).not.toHaveBeenCalled()
    await deleteOutsideEditor()
    expectDeletedWithDraft()
  } finally {
    quiesceRelease.resolve(true)
    try {
      await expect(moving).rejects.toThrow('ENOENT')
    } finally {
      unregister()
    }
  }
  expect(bridgeRename).toHaveBeenCalledOnce()
  expect(hasActiveEditorPathMoves()).toBe(false)
})

it('still suppresses the move’s own source delete until the native move has rekeyed the tab', async () => {
  useAppStore.getState().clearEditorDraft(id)
  useAppStore.getState().markFileDirty(id, false)
  bridgeRename.mockImplementationOnce(async ({ oldPath, newPath }) => {
    expect(oldPath).toBe(from)
    expect(newPath).toBe(to)
    await rename(oldPath, newPath)
    await deliverSourceDelete()
    const stillOpen = useAppStore.getState().openFiles.find((tab) => tab.id === id)
    expect(stillOpen?.filePath).toBe(from)
    expect(stillOpen?.externalMutation).toBeUndefined()
  })

  await moveOpenFile()
  await expect(readFile(to, 'utf8')).resolves.toBe(disk)
  await expect(readFile(from, 'utf8')).rejects.toThrow('ENOENT')
  expect(useAppStore.getState().openFiles.find((tab) => tab.filePath === to)?.relativePath).toBe(
    'moved.txt'
  )
  expect(hasActiveEditorPathMoves()).toBe(false)
})

it('does not recreate the old file when Save arrives before the rename reply', async () => {
  const renameReachedDisk = Promise.withResolvers<void>()
  const releaseReply = Promise.withResolvers<void>()
  bridgeRename.mockImplementationOnce(async ({ oldPath, newPath }) => {
    expect(oldPath).toBe(from)
    expect(newPath).toBe(to)
    await rename(oldPath, newPath)
    renameReachedDisk.resolve()
    await releaseReply.promise
  })
  const write = vi.fn(
    async ({
      filePath,
      content,
      diskPrecondition
    }: {
      filePath: string
      content: string
      diskPrecondition?: FileWriteDiskPrecondition
    }) => {
      expect([from, to]).toContain(filePath)
      return writeLocalTextFileWithDiskPrecondition(filePath, content, diskPrecondition)
    }
  )
  Object.assign(window.api.fs, {
    writeFile: write,
    readFile: async ({ filePath }: { filePath: string }) => {
      expect([from, to]).toContain(filePath)
      return readLocalFileContent(filePath)
    }
  })

  const moving = moveOpenFile()
  try {
    await renameReachedDisk.promise
    expect(useAppStore.getState().openFiles.find((tab) => tab.id === id)?.filePath).toBe(from)
    const save = await requestEditorFileSave({ fileId: id }).then(
      () => null,
      (error: unknown) => error
    )
    await expect(readFile(from, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(save).toMatchObject({ message: expect.stringMatching(/being moved/i) })
    expect(write).not.toHaveBeenCalled()
    expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
  } finally {
    releaseReply.resolve()
    await moving
  }

  const movedView = useAppStore.getState().openFiles.find((tab) => tab.filePath === to)
  if (!movedView) {
    throw new Error('Expected the moved editor view')
  }
  await requestEditorFileSave({ fileId: movedView.id })
  await expect(readFile(to, 'utf8')).resolves.toBe(draft)
  await expect(readFile(from, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})
