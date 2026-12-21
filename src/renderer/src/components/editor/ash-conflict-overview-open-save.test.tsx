// @vitest-environment happy-dom

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store/index'
import { makeWorktree, TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'
import { TooltipProvider } from '@/components/ui/tooltip'
import { joinPath } from '@/lib/path'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import type { GitStatusEntry } from '../../../../shared/git/status/git-status-types'
import type { FileWriteDiskPrecondition } from '../../../../shared/file-write-disk-precondition'
import { readLocalFileContent } from '../../../../main/ipc/filesystem/filesystem-file-content-inspection'
import { writeLocalTextFileWithDiskPrecondition } from '../../../../main/ipc/filesystem/local-disk-write-precondition'
import { openUncommittedEntry } from '../right-sidebar/source-control/listing/open-uncommitted-entry'
import type * as EditorLazyViews from './editor-lazy-views'
import { EditorConflictReviewSurface } from './EditorConflictReviewSurface'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { requestEditorFileSave } from './autosave/editor-autosave'

vi.mock('./editor-lazy-views', async (importOriginal) => ({
  ...(await importOriginal<typeof EditorLazyViews>()),
  MonacoEditor: ({ content }: { content: string }) => (
    <output data-testid="overview">{content}</output>
  )
}))

const worktreeId = 'wt-1'
const entry = {
  path: 'conflict.txt',
  status: 'modified',
  area: 'unstaged',
  conflictKind: 'both_modified',
  conflictStatus: 'unresolved',
  conflictStatusSource: 'git'
} satisfies GitStatusEntry
const gitStatusEntries = [entry]
const previewed =
  'title\n<<<<<<< HEAD\nchoice=local\n=======\nchoice=incoming\n>>>>>>> qa-incoming\nfooter\n'
const newer = previewed.replace('choice=local', 'choice=newer')
const resolved = 'title\nchoice=incoming\nfooter\n'
const store = useAppStore
let directory: string
let filePath: string
let fileId: string
let detach: (() => void) | undefined
let previewRead: (() => Promise<void>) | undefined
let diskReads: number
const attemptedPreconditions: (FileWriteDiskPrecondition | undefined)[] = []

function MountedEditor() {
  const files = store((state) => state.openFiles)
  const active = store((state) => state.activeFileId)
  const drafts = store((state) => state.editorDrafts)
  const file = files.find((candidate) => candidate.id === active) ?? null
  const { fileContents, diffContents, reloadContent } = useEditorPanelContentState({
    activeFile: file,
    openFiles: files,
    isChangesMode: false,
    gitStatusEntries,
    editorViewMode: {}
  })
  const edit = useEditorContentChangeHandler({ fileContents, diffContents })
  if (!file) {
    return null
  }
  if (file.mode === 'conflict-review') {
    return (
      <TooltipProvider>
        <EditorConflictReviewSurface
          activeFile={file}
          viewStateScopeId="fixture"
          fileContents={fileContents}
          editBuffers={drafts}
          openFiles={files}
          worktreeEntries={gitStatusEntries}
          pendingEditorReveal={null}
          getConflictNavigation={() => undefined}
          handleContentChangeForFile={edit}
          handleSaveForFile={async (target) => {
            await requestEditorFileSave({ fileId: target.id })
            return true
          }}
          reloadContent={reloadContent}
        />
      </TooltipProvider>
    )
  }
  const content = fileContents[file.id]
  return content ? (
    <textarea
      aria-label="Writable conflict"
      value={drafts[file.id] ?? content.content}
      onChange={(event) => edit(file, event.currentTarget.value)}
    />
  ) : null
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-conflict-overview-'))
  filePath = join(directory, entry.path)
  fileId = joinPath(directory, entry.path)
  await writeFile(filePath, previewed)
  diskReads = 0
  previewRead = undefined
  attemptedPreconditions.length = 0
  store.setState(store.getInitialState(), true)
  store.setState({
    activeWorktreeId: worktreeId,
    repos: [{ ...TEST_REPO, id: 'repo-1', path: directory }],
    worktreesByRepo: {
      'repo-1': [
        makeWorktree({ id: worktreeId, repoId: 'repo-1', path: directory, hostId: 'local' })
      ]
    },
    settings: createGlobalSettingsFixture({ editorAutoSave: false })
  })
  vi.stubGlobal('api', {
    fs: {
      readFile: async ({ filePath: requested }: { filePath: string }) => {
        expect(requested).toBe(fileId)
        const index = ++diskReads
        const result = await readLocalFileContent(filePath)
        if (index === 1) {
          await previewRead?.()
        }
        return result
      },
      writeFile: async ({
        filePath: requested,
        content,
        diskPrecondition
      }: {
        filePath: string
        content: string
        diskPrecondition?: FileWriteDiskPrecondition
      }) => {
        expect(requested).toBe(fileId)
        attemptedPreconditions.push(diskPrecondition)
        return writeLocalTextFileWithDiskPrecondition(filePath, content, diskPrecondition)
      }
    }
  })
  detach = attachEditorAutosaveController(store)
})

afterEach(async () => {
  cleanup()
  detach?.()
  store.setState(store.getInitialState(), true)
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})

function showReview() {
  // The Source Control Review conflicts action creates only the read-only overview at first.
  store.getState().openConflictReview(worktreeId, directory, gitStatusEntries, 'live-summary')
  render(<MountedEditor />)
}
async function openForEdit() {
  await act(async () => openUncommittedEntry(store.getState(), worktreeId, directory, entry))
  return screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Writable conflict' })
}
const live = () => store.getState().openFiles.find((file) => file.id === fileId)
const save = () => requestEditorFileSave({ fileId })

it('saves on the first attempt after viewing an unchanged conflict in the read-only overview', async () => {
  showReview()
  expect((await screen.findByTestId('overview')).textContent).toBe(previewed)
  expect(live()).toBeUndefined()
  const editor = await openForEdit()
  fireEvent.change(editor, { target: { value: resolved } })
  await act(async () => save())
  expect(await readFile(filePath, 'utf8')).toBe(resolved)
  expect(attemptedPreconditions).toEqual([
    expect.objectContaining({ expectedSignature: getDiskBaselineSignature(previewed) })
  ])
  expect(live()?.externalMutation).toBeFalsy()
})

it('loads current writable bytes independently of a held older overview snapshot', async () => {
  const admitted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  previewRead = () => {
    admitted.resolve()
    return release.promise
  }
  showReview()
  await admitted.promise
  expect(live()).toBeUndefined()
  try {
    await writeFile(filePath, newer)
    const editor = await openForEdit()
    expect(editor.value).toBe(newer)
    const currentBaseline = getDiskBaselineSignature(newer)
    expect(live()?.lastKnownDiskSignature).toBe(currentBaseline)
    fireEvent.change(editor, { target: { value: resolved } })
    await act(async () => release.resolve())
    expect(editor.value).toBe(resolved)
    expect(live()?.lastKnownDiskSignature).toBe(currentBaseline)
    await act(async () => save())
    expect(await readFile(filePath, 'utf8')).toBe(resolved)
  } finally {
    release.resolve()
  }
})

it('keeps the guarded file write and draft intact when disk changes after the editable load', async () => {
  showReview()
  await screen.findByTestId('overview')
  const editor = await openForEdit()
  fireEvent.change(editor, { target: { value: resolved } })
  await writeFile(filePath, newer)
  await act(async () => {
    await expect(save()).rejects.toThrow('changed on disk')
  })
  expect(await readFile(filePath, 'utf8')).toBe(newer)
  expect(editor.value).toBe(resolved)
  expect(attemptedPreconditions).toEqual([
    expect.objectContaining({ expectedSignature: getDiskBaselineSignature(previewed) })
  ])
  expect(live()?.externalMutation).toBe('changed')
})
