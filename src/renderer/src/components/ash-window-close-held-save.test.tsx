// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react'
import { Suspense } from 'react'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { showShutdownCheckpointFailureToast } from '@/lib/shutdown-checkpoint-failure-toast'
import { createGlobalSettingsFixture } from '../../../shared/global-settings-test-fixture'
import { getDiskBaselineSignature } from '../../../shared/disk-baseline-signature'
import { EditorDiffFileSurface } from './editor/EditorDiffFileSurface'
import { useEditorPanelContentState } from './editor/useEditorPanelContentState'
import { openUncommittedEntry } from './right-sidebar/source-control/listing/open-uncommitted-entry'
import {
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './editor/ash-external-change-real-file.test-fixture'
import { ORCA_EDITOR_FILE_SAVED_EVENT } from './editor/autosave/editor-autosave'
import { attachEditorAutosaveController } from './editor/autosave/editor-autosave-controller'
import { useEditorContentChangeHandler } from './editor/model-lifetime/buffer-text/use-editor-content-change-handler'
import { useEditorPanelSave } from './editor/save/commands/useEditorPanelSave'
import { assessWindowCloseRunningWork } from './terminal/window-close-running-work'
import { useTerminalEditorCloseDialogActions } from './use-terminal-editor-close-dialog-actions'
import { useTerminalEditorCloseFoundation } from './use-terminal-editor-close-foundation'
import { useTerminalEditorCloseQueue } from './use-terminal-editor-close-queue'
import { useTerminalWindowLifecycle } from './use-terminal-window-lifecycle'
import { dispatchWindowCloseRequest } from './window-close-request-coordinator'

// Match the pinned wrapper: a same-model controlled text update emits input, unlike a plain textarea.
vi.mock('./editor/diff/monaco-view/DiffViewer', async () => {
  const { useEffect, useRef, useState } = await import('react')
  function ControlledModifiedDiff({
    editable,
    modifiedContent,
    modifiedModelKey,
    onContentChange
  }: {
    editable: boolean
    modifiedContent: string
    modifiedModelKey: string
    onContentChange?: (content: string) => void
  }) {
    const model = useRef({ key: modifiedModelKey, text: modifiedContent })
    const callback = useRef(onContentChange)
    callback.current = onContentChange
    const [visible, setVisible] = useState(modifiedContent)
    useEffect(() => {
      if (model.current.key !== modifiedModelKey) {
        model.current = { key: modifiedModelKey, text: modifiedContent }
        setVisible(modifiedContent)
      } else if (model.current.text !== modifiedContent) {
        model.current.text = modifiedContent
        setVisible(modifiedContent)
        if (editable) {
          callback.current?.(modifiedContent)
        }
      }
    }, [editable, modifiedContent, modifiedModelKey])
    return (
      <textarea
        aria-label="Modified diff text"
        readOnly={!editable}
        value={visible}
        onChange={(event) => {
          const text = event.currentTarget.value
          model.current.text = text
          setVisible(text)
          callback.current?.(text)
        }}
      />
    )
  }
  return { default: ControlledModifiedDiff }
})
vi.mock('./terminal/window-close-running-work', () => ({ assessWindowCloseRunningWork: vi.fn() }))
vi.mock('@/lib/shutdown-checkpoint-failure-toast', () => ({
  showShutdownCheckpointFailureToast: vi.fn()
}))

const fileId = 'held-editor'
const saved = 'saved notes\n'
const draft = 'keep this draft\n'
const other = 'newer disk contents\n'
const request = { requestId: 72, isQuitting: true }
const ui = { confirmWindowClose: vi.fn(), cancelWindowClose: vi.fn() }
let root: string
let path: string
let detachAutosave: () => void

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(assessWindowCloseRunningWork).mockResolvedValue({ kind: 'none' })
  root = await mkdtemp(join(tmpdir(), 'ash-close-held-save-'))
  path = join(root, 'notes.txt')
  await writeFile(path, saved)
  openTestFileInWorkspace({ id: fileId, dir: root, path, baseline: saved })
  useAppStore.setState({ settings: createGlobalSettingsFixture({ editorAutoSave: false }) })
  useAppStore.getState().setEditorDraft(fileId, draft)
  useAppStore.getState().markFileDirty(fileId, true)
  installFixtureFileBridge(path, () => {})
  Object.assign(window.api, { ui })
  detachAutosave = attachEditorAutosaveController(useAppStore)
})

afterEach(async () => {
  cleanup()
  detachAutosave?.()
  vi.restoreAllMocks()
  useAppStore.setState(useAppStore.getInitialState(), true)
  Reflect.deleteProperty(window, 'api')
  await rm(root, { recursive: true, force: true })
})

function useMountedEditorClose() {
  const openFiles = useAppStore((state) => state.openFiles)
  const { activeWorktreeId, closeFile, setActiveFile, setActiveTabType, setActiveBrowserTab } =
    useAppStore.getState()
  const foundation = useTerminalEditorCloseFoundation({ openFiles })
  const queue = useTerminalEditorCloseQueue({
    ...foundation,
    activeWorktreeId,
    closeFile,
    setActiveFile,
    setActiveTabType
  })
  const actions = useTerminalEditorCloseDialogActions({ ...foundation, ...queue })
  useTerminalWindowLifecycle({
    activeBrowserTabId: null,
    activeTabType: 'editor',
    activeWorktreeBrowserTabIdsKey: '',
    proceedToNativeWindowClose: foundation.proceedToNativeWindowClose,
    queueEditorCloseRequests: queue.queueEditorCloseRequests,
    renderedActiveWorktreeId: activeWorktreeId,
    setActiveBrowserTab,
    setActiveTabType,
    windowCloseAfterDirtyRef: foundation.windowCloseAfterDirtyRef
  })
  return { ...foundation, ...queue, ...actions }
}

it.each(['written', 'disk changed'] as const)(
  'waits for the in-flight Save and Close before acting on Quit (%s)',
  async (outcome) => {
    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    act(() => result.current.handleCloseFile(fileId))
    expect(result.current.saveDialogFileId).toBe(fileId)
    let saving: Promise<void> | undefined
    let whileWriting: { assessments: number; replies: number }
    try {
      await act(async () => {
        saving = result.current.handleSaveDialogSave()
        await startWrite.promise
      })
      await act(async () => dispatchWindowCloseRequest(request))
      whileWriting = {
        assessments: vi.mocked(assessWindowCloseRunningWork).mock.calls.length,
        replies: ui.confirmWindowClose.mock.calls.length + ui.cancelWindowClose.mock.calls.length
      }
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
      expect(await readFile(path, 'utf8')).toBe(saved)
      if (outcome === 'disk changed') {
        await writeFile(path, other)
      }
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await saving
      })
    }

    expect(whileWriting).toEqual({ assessments: 0, replies: 0 })
    expect(writeGate).toHaveBeenCalledOnce()
    if (outcome === 'written') {
      expect(await readFile(path, 'utf8')).toBe(draft)
      expect(useAppStore.getState().openFiles).toHaveLength(0)
      expect(assessWindowCloseRunningWork).toHaveBeenCalledExactlyOnceWith({ isQuitting: true })
      expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
      expect(ui.cancelWindowClose).not.toHaveBeenCalled()
    } else {
      expect(await readFile(path, 'utf8')).toBe(other)
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
      expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)
      expect(result.current.saveDialogFileId).toBe(fileId)
      expect(assessWindowCloseRunningWork).not.toHaveBeenCalled()
      expect(ui.confirmWindowClose).not.toHaveBeenCalled()
      expect(ui.cancelWindowClose).not.toHaveBeenCalled()
      act(() => result.current.handleSaveDialogCancel())
      expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
    }
  }
)

it.each(['quit', 'tab'] as const)(
  'handles another file becoming dirty during Save and Close only for the owning Quit (%s)',
  async (kind) => {
    const nextPath = join(root, 'other.txt')
    await writeFile(nextPath, saved)
    const nextId = useAppStore.getState().openFile({
      filePath: nextPath,
      relativePath: 'other.txt',
      worktreeId: 'wt-1',
      language: 'plaintext',
      mode: 'edit',
      lastKnownDiskSignature: getDiskBaselineSignature(saved)
    })
    const editor = renderHook(() =>
      useEditorContentChangeHandler({
        fileContents: { [nextId]: { content: saved, isBinary: false } },
        diffContents: {}
      })
    )
    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    let saving: Promise<void> | undefined
    try {
      if (kind === 'quit') {
        await act(async () => dispatchWindowCloseRequest(request))
      } else {
        act(() => result.current.handleCloseFile(fileId))
      }
      expect(result.current.saveDialogFileId).toBe(fileId)
      await act(async () => {
        saving = result.current.handleSaveDialogSave()
        await startWrite.promise
      })
      expect(result.current.saveDialogFileId).toBeNull()
      const nextFile = useAppStore.getState().openFiles.find((file) => file.id === nextId)
      expect(nextFile?.isDirty).toBe(false)
      act(() => editor.result.current(nextFile!, other))
      expect(useAppStore.getState().editorDrafts[nextId]).toBe(other)
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await saving
      })
    }

    expect(writeGate).toHaveBeenCalledOnce()
    expect(await readFile(path, 'utf8')).toBe(draft)
    expect(await readFile(nextPath, 'utf8')).toBe(saved)
    expect(useAppStore.getState().editorDrafts[nextId]).toBe(other)
    expect(result.current.saveDialogFileId).toBe(kind === 'quit' ? nextId : null)
    expect(assessWindowCloseRunningWork).not.toHaveBeenCalled()
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()
    if (kind === 'quit') {
      await waitFor(() => expect(result.current.isClosingRef.current).toBe(false))
      act(() => result.current.handleSaveDialogCancel())
      expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
    }
    expect(useAppStore.getState().editorDrafts[nextId]).toBe(other)
  }
)

it.each(['none', 'running'] as const)(
  'reopens the unsaved-file decision when an edit arrives during the pending Quit work probe (%s)',
  async (kind) => {
    useAppStore.getState().clearEditorDraft(fileId)
    useAppStore.getState().markFileDirty(fileId, false)
    const workProbe = Promise.withResolvers<{ kind: typeof kind }>()
    vi.mocked(assessWindowCloseRunningWork).mockReturnValueOnce(workProbe.promise)
    const { result } = renderHook(useMountedEditorClose)
    const editor = renderHook(() =>
      useEditorContentChangeHandler({
        fileContents: { [fileId]: { content: saved, isBinary: false } },
        diffContents: {}
      })
    )
    await act(async () => dispatchWindowCloseRequest(request))
    expect(assessWindowCloseRunningWork).toHaveBeenCalledExactlyOnceWith({ isQuitting: true })
    expect(result.current.saveDialogFileId).toBeNull()
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
    act(() => editor.result.current(useAppStore.getState().openFiles[0], other))
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(other)

    await act(async () => workProbe.resolve({ kind }))
    if (kind === 'running') {
      expect(result.current.windowCloseDialogOpen).toBe(true)
      act(() => result.current.confirmNativeWindowClose())
      expect(result.current.windowCloseDialogOpen).toBe(false)
    }
    expect(await readFile(path, 'utf8')).toBe(saved)
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(other)
    expect({
      prompt: result.current.saveDialogFileId,
      canceled: ui.cancelWindowClose.mock.calls,
      confirmed: ui.confirmWindowClose.mock.calls,
      checkpointErrors: vi.mocked(showShutdownCheckpointFailureToast).mock.calls.length
    }).toEqual({ prompt: fileId, canceled: [], confirmed: [], checkpointErrors: 0 })
    if (kind === 'none') {
      act(() => result.current.handleSaveDialogCancel())
      expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(other)
      return
    }
    vi.mocked(assessWindowCloseRunningWork).mockResolvedValueOnce({ kind: 'running' })
    await act(async () => result.current.handleSaveDialogSave())
    expect(await readFile(path, 'utf8')).toBe(other)
    expect(assessWindowCloseRunningWork).toHaveBeenCalledTimes(2)
    expect(result.current.windowCloseDialogOpen).toBe(true)
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
    act(() => result.current.confirmNativeWindowClose())
    expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()
  }
)

it.each([
  { name: 'new text', content: other },
  { name: 'Undo to the earlier disk text', content: saved },
  { name: 'opted-in autosave Undo', content: saved, autosave: true },
  { name: 'no later edit', content: null }
])(
  'uses Don’t Save only for the edits already present when it was chosen ($name)',
  async ({ autosave = false, content }) => {
    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    const editor = renderHook(() => {
      const openFiles = useAppStore((state) => state.openFiles)
      const activeFile = openFiles.find((file) => file.id === fileId) ?? null
      const onChange = useEditorContentChangeHandler({
        fileContents: { [fileId]: { content: saved, isBinary: false } },
        diffContents: {}
      })
      const { handleSave } = useEditorPanelSave({
        activeFile,
        openFiles,
        requestRenameForFile: () => {}
      })
      return { handleSave, change: (text: string) => onChange(activeFile, text) }
    })

    let saving: Promise<boolean> | undefined
    let discarding: Promise<void> | undefined
    try {
      await act(async () => {
        if (autosave) {
          useAppStore.setState({
            settings: createGlobalSettingsFixture({
              editorAutoSave: true,
              editorAutoSaveDelayMs: 250
            })
          })
        } else {
          saving = editor.result.current.handleSave(draft)
        }
        await startWrite.promise
      })
      act(() => result.current.handleCloseFile(fileId))
      expect(result.current.saveDialogFileId).toBe(fileId)
      act(() => {
        discarding = result.current.handleSaveDialogDiscard()
      })
      expect(result.current.saveDialogFileId).toBeNull()
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
      if (content !== null) {
        act(() => editor.result.current.change(content))
        if (!autosave) {
          expect(useAppStore.getState().editorDrafts[fileId]).toBe(content)
        }
      }
      expect(await readFile(path, 'utf8')).toBe(saved)
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await Promise.all([saving, discarding])
      })
    }
    expect(await readFile(path, 'utf8')).toBe(draft)
    expect(writeGate).toHaveBeenCalledOnce()
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()
    if (content === null) {
      expect(result.current.saveDialogFileId).toBeNull()
      expect(useAppStore.getState().openFiles).toHaveLength(0)
      expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
      return
    }
    expect({
      prompt: result.current.saveDialogFileId,
      open: useAppStore.getState().openFiles.map((file) => file.id),
      currentDraft: useAppStore.getState().editorDrafts[fileId]
    }).toEqual({ prompt: fileId, open: [fileId], currentDraft: content })
    await act(async () => result.current.handleSaveDialogSave())
    expect(await readFile(path, 'utf8')).toBe(content)
    expect(writeGate).toHaveBeenCalledTimes(2)
    expect(useAppStore.getState().openFiles).toHaveLength(0)
  }
)

it.each(['cancel', 'retry'] as const)(
  'preserves the tab when a timed-out Save and Close settles before a new decision (%s)',
  async (decision) => {
    vi.useFakeTimers()
    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const didSave = Promise.withResolvers<void>()
    const watchSave = () => didSave.resolve()
    window.addEventListener(ORCA_EDITOR_FILE_SAVED_EVENT, watchSave, { once: true })
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    let saving: Promise<void> | undefined
    try {
      await act(async () => dispatchWindowCloseRequest(request))
      expect(result.current.saveDialogFileId).toBe(fileId)
      await act(async () => {
        saving = result.current.handleSaveDialogSave()
        await startWrite.promise
      })
      expect(result.current.saveDialogFileId).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
        await saving
      })
      expect(result.current.saveDialogFileId).toBe(fileId)
      expect(await readFile(path, 'utf8')).toBe(saved)
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)

      if (decision === 'cancel') {
        act(() => result.current.handleSaveDialogCancel())
        expect(result.current.saveDialogFileId).toBeNull()
        expect(ui.cancelWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
      }

      await act(async () => {
        releaseWrite.resolve()
        await didSave.promise
      })
      expect(await readFile(path, 'utf8')).toBe(draft)
      expect(writeGate).toHaveBeenCalledOnce()
      expect(ui.confirmWindowClose).not.toHaveBeenCalled()
      expect(useAppStore.getState().openFiles).toEqual([
        expect.objectContaining({ id: fileId, isDirty: false })
      ])
      if (decision === 'retry') {
        expect(result.current.saveDialogFileId).toBe(fileId)
        expect(ui.cancelWindowClose).not.toHaveBeenCalled()
        await act(async () => result.current.handleSaveDialogSave())
        expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
        expect(useAppStore.getState().openFiles).toHaveLength(0)
        expect(writeGate).toHaveBeenCalledOnce()
      }
    } finally {
      window.removeEventListener(ORCA_EDITOR_FILE_SAVED_EVENT, watchSave)
      releaseWrite.resolve()
      vi.useRealTimers()
    }
  }
)

it.each([
  { name: 'new text', quitAfterEdit: false, undo: false },
  { name: 'undo after Quit', quitAfterEdit: false, undo: true },
  { name: 'undo before Quit', quitAfterEdit: true, undo: true }
])(
  'requires another explicit Save to close after a newer edit ($name)',
  async ({ quitAfterEdit, undo }) => {
    const newerDraft = undo ? saved : 'new content typed while saving\n'
    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    const editor = renderHook(() =>
      useEditorContentChangeHandler({
        fileContents: { [fileId]: { content: saved, isBinary: false } },
        diffContents: {}
      })
    )
    act(() => result.current.handleCloseFile(fileId))
    expect(result.current.saveDialogFileId).toBe(fileId)
    let saving: Promise<void> | undefined
    try {
      await act(async () => {
        saving = result.current.handleSaveDialogSave()
        await startWrite.promise
      })
      expect(result.current.saveDialogFileId).toBeNull()
      if (!quitAfterEdit) {
        await act(async () => dispatchWindowCloseRequest(request))
      }
      act(() => editor.result.current(useAppStore.getState().openFiles[0], newerDraft))
      if (quitAfterEdit) {
        await act(async () => dispatchWindowCloseRequest(request))
      }
      expect(assessWindowCloseRunningWork).not.toHaveBeenCalled()
      expect(ui.confirmWindowClose).not.toHaveBeenCalled()
      expect(ui.cancelWindowClose).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await saving
      })
    }

    expect(await readFile(path, 'utf8')).toBe(draft)
    expect(writeGate).toHaveBeenCalledOnce()
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(newerDraft)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)
    expect(result.current.saveDialogFileId).toBe(fileId)
    expect(assessWindowCloseRunningWork).not.toHaveBeenCalled()
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()

    await act(async () => result.current.handleSaveDialogSave())
    expect(await readFile(path, 'utf8')).toBe(newerDraft)
    expect(writeGate).toHaveBeenCalledTimes(2)
    expect(useAppStore.getState().openFiles).toHaveLength(0)
    expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()
  }
)

const noDocumentOpen = async (): Promise<void> => {}
const noDirectSave = async (): Promise<boolean> => false

function MountedUnstagedDiff({ id }: { id: string }) {
  const openFiles = useAppStore((state) => state.openFiles)
  const activeFile = openFiles.find((file) => file.id === id) ?? null
  const editBuffer = useAppStore((state) => state.editorDrafts[id])
  const { fileContents, diffContents, reloadContent } = useEditorPanelContentState({
    activeFile,
    isChangesMode: false,
    openFiles,
    gitStatusEntries: undefined,
    editorViewMode: {}
  })
  const change = useEditorContentChangeHandler({ fileContents, diffContents })
  if (!activeFile) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <EditorDiffFileSurface
        activeFile={activeFile}
        diffContent={diffContents[id]}
        editBuffer={editBuffer}
        resolvedLanguage="plaintext"
        sideBySide
        viewStateScopeId={id}
        diffViewStateKey={id}
        mdViewMode="source"
        isMarkdown={false}
        showMarkdownTableOfContents={false}
        onCloseMarkdownTableOfContents={() => {}}
        markdownAnnotationsEnabled={false}
        markdownDocuments={{
          markdownDocuments: [],
          openMarkdownDocument: noDocumentOpen,
          onOpenDocLink: () => {},
          previewProps: { markdownDocuments: [], onOpenDocument: noDocumentOpen },
          mdSave: noDirectSave
        }}
        onContentChange={(content) => change(activeFile, content)}
        onSave={noDirectSave}
        reloadContent={reloadContent}
      />
    </Suspense>
  )
}

it.each([false, true])(
  'only intervening input prevents a writable Diff discard (typed later: %s)',
  async (typedLater) => {
    useAppStore.getState().closeFile(fileId, { captureRecentlyClosed: false })
    useAppStore.setState({ activeWorktreeId: 'wt-1' })
    Object.assign(window.api, {
      git: {
        diff: vi.fn<typeof window.api.git.diff>(async () => ({
          kind: 'text',
          originalContent: 'Git index text\n',
          modifiedContent: await readFile(path, 'utf8'),
          originalIsBinary: false,
          modifiedIsBinary: false
        }))
      }
    })
    openUncommittedEntry(
      useAppStore.getState(),
      'wt-1',
      root,
      { path: 'notes.txt', status: 'modified', area: 'unstaged' },
      { preview: false }
    )
    const diffTab = useAppStore.getState().openFiles[0]
    render(<MountedUnstagedDiff id={diffTab.id} />)
    const modified = await screen.findByRole('textbox', { name: 'Modified diff text' })
    expect(modified).toHaveProperty('value', saved)
    await waitFor(() => {
      expect(useAppStore.getState().openFiles[0]?.lastKnownDiskSignature).toBe(
        getDiskBaselineSignature(saved)
      )
    })
    fireEvent.change(modified, { target: { value: draft } })
    expect(useAppStore.getState().editorDrafts[diffTab.id]).toBe(draft)

    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    const editor = renderHook(() => {
      const openFiles = useAppStore((state) => state.openFiles)
      return useEditorPanelSave({
        activeFile: openFiles.find((file) => file.id === diffTab.id) ?? null,
        openFiles,
        requestRenameForFile: () => {}
      })
    })
    let saving: Promise<boolean> | undefined
    let discarding: Promise<void> | undefined
    try {
      await act(async () => {
        saving = editor.result.current.handleSave(draft)
        await startWrite.promise
      })
      act(() => result.current.handleCloseFile(diffTab.id))
      expect(result.current.saveDialogFileId).toBe(diffTab.id)
      act(() => {
        discarding = result.current.handleSaveDialogDiscard()
      })
      expect(result.current.saveDialogFileId).toBeNull()
      expect(modified).toHaveProperty('value', draft)
      if (typedLater) {
        fireEvent.change(modified, { target: { value: other } })
        expect(useAppStore.getState().editorDrafts[diffTab.id]).toBe(other)
      }
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await Promise.all([saving, discarding])
      })
    }
    expect(await readFile(path, 'utf8')).toBe(draft)
    expect(writeGate).toHaveBeenCalledOnce()
    expect({
      prompt: result.current.saveDialogFileId,
      open: useAppStore.getState().openFiles.map((file) => file.id),
      draft: useAppStore.getState().editorDrafts[diffTab.id]
    }).toEqual(
      typedLater
        ? { prompt: diffTab.id, open: [diffTab.id], draft: other }
        : { prompt: null, open: [], draft: undefined }
    )
    if (typedLater) {
      await act(async () => result.current.handleSaveDialogSave())
      expect(await readFile(path, 'utf8')).toBe(other)
      expect(writeGate).toHaveBeenCalledTimes(2)
      expect(useAppStore.getState().openFiles).toHaveLength(0)
    }
  }
)

it.each([false, true])(
  'keeps Undo to disk text in a writable unstaged diff (Quit after Undo: %s)',
  async (quitAfterUndo) => {
    useAppStore.getState().closeFile(fileId, { captureRecentlyClosed: false })
    useAppStore.setState({ activeWorktreeId: 'wt-1' })
    const diff = vi.fn<typeof window.api.git.diff>(async () => ({
      kind: 'text',
      originalContent: 'original Git index text\n',
      modifiedContent: await readFile(path, 'utf8'),
      originalIsBinary: false,
      modifiedIsBinary: false
    }))
    Object.assign(window.api, { git: { diff } })
    openUncommittedEntry(
      useAppStore.getState(),
      'wt-1',
      root,
      { path: 'notes.txt', status: 'modified', area: 'unstaged' },
      { preview: false }
    )
    const diffTab = useAppStore.getState().openFiles[0]
    expect(diffTab).toMatchObject({ filePath: path, mode: 'diff', diffSource: 'unstaged' })
    expect(diffTab.lastKnownDiskSignature).toBeUndefined()
    render(<MountedUnstagedDiff id={diffTab.id} />)
    const modifiedEditor = await screen.findByRole('textbox', { name: 'Modified diff text' })
    expect(modifiedEditor).toHaveProperty('readOnly', false)
    expect(modifiedEditor).toHaveProperty('value', saved)
    await waitFor(() => {
      expect(useAppStore.getState().openFiles[0]?.lastKnownDiskSignature).toBe(
        getDiskBaselineSignature(saved)
      )
    })
    expect(diff).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: root, filePath: 'notes.txt', staged: false })
    )
    fireEvent.change(modifiedEditor, { target: { value: draft } })
    expect(useAppStore.getState().editorDrafts[diffTab.id]).toBe(draft)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)

    const startWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
      startWrite.resolve()
      await releaseWrite.promise
      return write(args)
    })
    const { result } = renderHook(useMountedEditorClose)
    act(() => result.current.handleCloseFile(diffTab.id))
    expect(result.current.saveDialogFileId).toBe(diffTab.id)
    let saving: Promise<void> | undefined
    let repliesWhileHeld: number
    try {
      await act(async () => {
        saving = result.current.handleSaveDialogSave()
        await startWrite.promise
      })
      if (!quitAfterUndo) {
        await act(async () => dispatchWindowCloseRequest(request))
      }
      fireEvent.change(modifiedEditor, { target: { value: saved } })
      if (quitAfterUndo) {
        await act(async () => dispatchWindowCloseRequest(request))
      }
      repliesWhileHeld =
        ui.confirmWindowClose.mock.calls.length + ui.cancelWindowClose.mock.calls.length
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await saving
      })
    }

    expect(await readFile(path, 'utf8')).toBe(draft)
    expect(writeGate).toHaveBeenCalledOnce()
    expect(useAppStore.getState().editorDrafts[diffTab.id]).toBe(saved)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)
    expect(modifiedEditor).toHaveProperty('value', saved)
    expect(result.current.saveDialogFileId).toBe(diffTab.id)
    expect(repliesWhileHeld).toBe(0)
    expect(assessWindowCloseRunningWork).not.toHaveBeenCalled()
    expect(ui.confirmWindowClose).not.toHaveBeenCalled()
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()

    await act(async () => result.current.handleSaveDialogSave())
    expect(await readFile(path, 'utf8')).toBe(saved)
    expect(writeGate).toHaveBeenCalledTimes(2)
    expect(useAppStore.getState().openFiles).toHaveLength(0)
    expect(ui.confirmWindowClose).toHaveBeenCalledExactlyOnceWith(request.requestId)
    expect(ui.cancelWindowClose).not.toHaveBeenCalled()
  }
)
