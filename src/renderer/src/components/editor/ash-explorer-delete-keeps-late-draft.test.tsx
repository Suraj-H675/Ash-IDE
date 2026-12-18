// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { ConfirmationDialogContext } from '@/components/confirmation-dialog-context'
import { useFileDeletion } from '@/components/right-sidebar/file-explorer/mutations/useFileDeletion'
import { clearFileExplorerUndoHistory } from '@/components/right-sidebar/file-explorer/mutations/fileExplorerUndoRedo'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import { TRASH_DELETE_FAILED_MESSAGE } from '../../../../shared/trash-delete-failure'
import { requestEditorSaveQuiesce } from './autosave/editor-autosave'
import { AUTOSAVE_HOLD_BACKSTOP_MS } from './autosave/editor-autosave-holds'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { registerPendingEditorFlush } from './save/flush/editor-pending-flush'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'
import {
  deliverSecondFixtureConflict,
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './ash-external-change-real-file.test-fixture'

const id = 'explorer-deletion'
const initial = 'initial file contents\n'
const latest = 'written in the editor while Trash was pending\n'

function MountedExplorerDelete({
  path,
  refreshDir
}: {
  path: string
  refreshDir: (parent: string) => Promise<void>
}) {
  const openFiles = useAppStore((state) => state.openFiles)
  const closeFile = useAppStore((state) => state.closeFile)
  const draft = useAppStore((state) => state.editorDrafts[id])
  const liveFile = openFiles.find((file) => file.id === id)
  const change = useEditorContentChangeHandler({
    fileContents: { [id]: { content: initial, isBinary: false } },
    diffContents: {}
  })
  const { requestDelete } = useFileDeletion({
    activeWorktreeId: 'wt-1',
    closeFile,
    refreshDir,
    setSelectedPaths: () => {},
    isWindows: false
  })
  return (
    <>
      <button
        type="button"
        onClick={() =>
          requestDelete({
            name: 'notes.txt',
            relativePath: 'notes.txt',
            path,
            depth: 0,
            isDirectory: false,
            operationOwner: { kind: 'local' }
          })
        }
      >
        Delete fixture file
      </button>
      {liveFile && (
        <textarea
          aria-label="Editor"
          value={draft ?? initial}
          onChange={(event) => change(liveFile, event.currentTarget.value)}
        />
      )}
    </>
  )
}

afterEach(() => {
  cleanup()
  clearFileExplorerUndoHistory()
  useAppStore.setState(useAppStore.getInitialState(), true)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  'successful delete keeps late edit',
  'successful delete closes clean',
  'pending editor flush is retained',
  'same-id replacement stays open',
  'clean same-id replacement retains its pending input',
  'same-id replacement at a different path is unrelated',
  'cancel restores autosave',
  'slow cancel restores autosave',
  'slow failure restores autosave',
  'slow cancel preserves a genuine external change',
  'other path hold still marks an overdue conflict'
] as const)('Explorer Delete preserves the user’s edit boundary (%s)', async (scenario) => {
  const dir = await mkdtemp(join(tmpdir(), 'ash-explorer-delete-'))
  const path = join(dir, 'notes.txt')
  const trashed = join(dir, 'private-trash')
  const unrelated = join(dir, 'another-note.txt')
  const genuineExternal = scenario === 'slow cancel preserves a genuine external change'
  const abortAtConfirmation =
    genuineExternal ||
    scenario === 'cancel restores autosave' ||
    scenario === 'slow cancel restores autosave'
  const refusesDelete = scenario === 'slow failure restores autosave'
  const slow = genuineExternal || refusesDelete || scenario === 'slow cancel restores autosave'
  const replacementWithPending = scenario === 'clean same-id replacement retains its pending input'
  const unrelatedReplacement = scenario === 'same-id replacement at a different path is unrelated'
  const genericPathHold = scenario === 'other path hold still marks an overdue conflict'
  const entered = Promise.withResolvers<void>()
  const letDeleteFinish = Promise.withResolvers<void>()
  const returned = Promise.withResolvers<void>()
  const refresh = Promise.withResolvers<void>()
  const failedNotice = Promise.withResolvers<void>()
  const approvePermanent = Promise.withResolvers<boolean>()
  const writes: string[] = []
  const fileWriteSeen = Promise.withResolvers<void>()
  const deletePath = vi.fn(async (args: { targetPath: string; permanent?: boolean }) => {
    expect(args.targetPath).toBe(path)
    expect(args.permanent).toBeUndefined()
    entered.resolve()
    try {
      await letDeleteFinish.promise
      if (abortAtConfirmation) {
        throw new Error(TRASH_DELETE_FAILED_MESSAGE)
      }
      if (refusesDelete) {
        throw new Error('Unchanged fixture file could not be trashed')
      }
      // A real test file moves into job-owned Trash; do not call the host Trash implementation.
      await rename(path, trashed)
    } finally {
      returned.resolve()
    }
  })
  const refreshDir = vi.fn(async () => {
    refresh.resolve()
  })
  const confirm = vi.fn(() => {
    failedNotice.resolve()
    return approvePermanent.promise
  })
  await writeFile(path, initial)
  if (unrelatedReplacement) {
    await writeFile(unrelated, 'unrelated file bytes')
  }
  openTestFileInWorkspace({ id, path, dir, baseline: initial })
  expect(useAppStore.getState().openFiles[0]?.lastKnownDiskSignature).toBe(
    getDiskBaselineSignature(initial)
  )
  useAppStore.setState({
    settings: createGlobalSettingsFixture({
      editorAutoSave:
        abortAtConfirmation || refusesDelete || scenario === 'successful delete keeps late edit',
      editorAutoSaveDelayMs: 250
    })
  })
  installFixtureFileBridge(path, () => {
    writes.push(useAppStore.getState().editorDrafts[id] ?? '')
    fileWriteSeen.resolve()
  })
  window.api.fs.deletePath = deletePath
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const detach = attachEditorAutosaveController(useAppStore)
  let forgetPendingEditor: (() => void) | undefined
  let releaseGenericHold: (() => void) | undefined
  const flushSuccessor = vi.fn(() => {
    useAppStore.getState().setEditorDraft(id, latest)
    useAppStore.getState().markFileDirty(id, true)
  })
  try {
    render(
      <ConfirmationDialogContext.Provider value={confirm}>
        <MountedExplorerDelete path={path} refreshDir={refreshDir} />
      </ConfirmationDialogContext.Provider>
    )
    if (genericPathHold) {
      releaseGenericHold = await requestEditorSaveQuiesce({
        worktreeId: 'wt-1',
        worktreePath: dir,
        relativePath: 'notes.txt',
        runtimeEnvironmentId: null
      })
      fireEvent.change(screen.getByRole('textbox', { name: 'Editor' }), {
        target: { value: latest }
      })
      await act(async () => vi.advanceTimersByTimeAsync(AUTOSAVE_HOLD_BACKSTOP_MS))
      expect(useAppStore.getState().openFiles[0]?.externalMutation).toBe('changed')
      expect(useAppStore.getState().editorDrafts[id]).toBe(latest)
      expect(deletePath).not.toHaveBeenCalled()
      return
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete fixture file' }))
      await entered.promise
    })
    if (
      scenario === 'same-id replacement stays open' ||
      replacementWithPending ||
      unrelatedReplacement
    ) {
      const before = useAppStore.getState()
      const beforeViews = before.editorBufferViews[before.editorBufferIdOf[id]]
      expect(beforeViews).toContain(id)
      act(() => {
        useAppStore.getState().closeFile(id)
        expect(
          useAppStore.getState().openFile(
            {
              filePath: unrelatedReplacement ? unrelated : path,
              relativePath: unrelatedReplacement ? 'another-note.txt' : 'notes.txt',
              worktreeId: 'wt-1',
              language: 'plaintext',
              mode: 'edit'
            },
            { reopenId: id }
          )
        ).toBe(id)
      })
      const replacement = useAppStore.getState()
      expect(replacement.editorBufferViews[replacement.editorBufferIdOf[id]]).not.toBe(beforeViews)
      expect(replacement.openFiles[0]?.isDirty).toBe(false)
      expect(replacement.editorDrafts[id]).toBeUndefined()
      if (replacementWithPending || unrelatedReplacement) {
        forgetPendingEditor = registerPendingEditorFlush(id, flushSuccessor, () => true)
      }
    }
    if (scenario === 'pending editor flush is retained') {
      // The mounted buffer's provider has not published its latest text to the Store yet.
      let pending = true
      forgetPendingEditor = registerPendingEditorFlush(
        id,
        () => {
          pending = false
          useAppStore.getState().setEditorDraft(id, latest)
          useAppStore.getState().markFileDirty(id, true)
        },
        () => pending
      )
    }
    if (scenario === 'successful delete keeps late edit' || abortAtConfirmation || refusesDelete) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Editor' }), {
        target: { value: latest }
      })
      expect(useAppStore.getState().editorDrafts[id]).toBe(latest)
    }
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(await readFile(path, 'utf8')).toBe(initial)
    expect(writes).toEqual([])
    if (abortAtConfirmation || refusesDelete) {
      if (abortAtConfirmation) {
        // Exercise the real hook's permanent fallback, held at its confirmation.
        await act(async () => {
          letDeleteFinish.resolve()
          await failedNotice.promise
        })
      }
      if (genuineExternal) {
        // Independent persisted bytes and real dirty-file watcher, not a manually seeded marker.
        await deliverSecondFixtureConflict(dir, path, id, 'dirty file watcher')
      }
      if (slow) {
        await act(async () => vi.advanceTimersByTimeAsync(AUTOSAVE_HOLD_BACKSTOP_MS))
      }
      expect(writes).toEqual([])
      expect(useAppStore.getState().openFiles[0]?.externalMutation).toBe(
        genuineExternal ? 'changed' : undefined
      )
      await act(async () => {
        letDeleteFinish.resolve()
        approvePermanent.resolve(false)
        await returned.promise
      })
      if (genuineExternal) {
        await act(async () => vi.advanceTimersByTimeAsync(300))
        expect(await readFile(path, 'utf8')).toBe('second external version\n')
        expect(useAppStore.getState().openFiles[0]?.externalMutation).toBe('changed')
        expect(useAppStore.getState().editorDrafts[id]).toBe(latest)
        expect(writes).toEqual([])
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(300)
          await fileWriteSeen.promise
        })
        await vi.waitFor(async () => expect(await readFile(path, 'utf8')).toBe(latest))
        expect(writes).toEqual([latest])
      }
      expect(confirm).toHaveBeenCalledTimes(abortAtConfirmation ? 1 : 0)
      expect(deletePath).toHaveBeenCalledTimes(1)
      expect(refreshDir).not.toHaveBeenCalled()
      expect(useAppStore.getState().openFiles[0]?.id).toBe(id)
      return
    }
    await act(async () => {
      letDeleteFinish.resolve()
      await refresh.promise
    })
    await expect(readFile(path, 'utf8')).rejects.toHaveProperty('code', 'ENOENT')
    expect(await readFile(trashed, 'utf8')).toBe(initial)
    expect(writes).toEqual([])
    if (scenario === 'successful delete closes clean') {
      expect(useAppStore.getState().openFiles).toEqual([])
    } else if (
      scenario === 'same-id replacement stays open' ||
      replacementWithPending ||
      unrelatedReplacement
    ) {
      expect(useAppStore.getState().openFiles).toEqual([
        expect.objectContaining({
          id,
          isDirty: false,
          filePath: unrelatedReplacement ? unrelated : path
        })
      ])
      expect(useAppStore.getState().openFiles[0]?.externalMutation).toBeUndefined()
      expect(flushSuccessor).not.toHaveBeenCalled()
      if (replacementWithPending || unrelatedReplacement) {
        // The stale operation never retires, flushes or re-labels the successor.
        act(() => flushSuccessor())
        expect(useAppStore.getState().editorDrafts[id]).toBe(latest)
      }
      if (unrelatedReplacement) {
        expect(await readFile(unrelated, 'utf8')).toBe('unrelated file bytes')
      }
    } else {
      expect(useAppStore.getState().openFiles).toEqual([
        expect.objectContaining({ id, isDirty: true, externalMutation: 'deleted' })
      ])
      expect(useAppStore.getState().editorDrafts[id]).toBe(latest)
      expect(screen.getByRole('textbox', { name: 'Editor' })).toHaveProperty('value', latest)
      await act(async () => vi.advanceTimersByTimeAsync(300))
      await expect(readFile(path, 'utf8')).rejects.toHaveProperty('code', 'ENOENT')
    }
  } finally {
    letDeleteFinish.resolve()
    approvePermanent.resolve(false)
    forgetPendingEditor?.()
    releaseGenericHold?.()
    detach()
    await rm(dir, { recursive: true, force: true })
  }
})
