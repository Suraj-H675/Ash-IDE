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
import { Suspense, useState } from 'react'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import { workspaceSessionStateSchema } from '../../../../shared/workspace-session/workspace-session-schema'
import type { WorkspaceSessionPatch } from '../../../../shared/workspace-session/workspace-session-state-types'
import { useAppSessionPersistence } from '@/app-shell/use-app-session-persistence'
import { reconcileHydratedWorkspaceTabModels } from '@/app-shell/reconcile-hydrated-workspace-tab-models'
import { buildWorkspaceSessionPayload } from '@/lib/workspace-session'
import { RecoveredDiffDrafts } from './RecoveredDiffDrafts'
import { mergeFetchedWorktrees } from '@/store/slices/worktrees/listing/fetched-worktree-merge'
import { forgetAuthoritativelyRemovedWorktrees } from '@/store/slices/worktrees/listing/authoritative-worktree-removal-memory'
import {
  splitWorkspaceSessionByHost,
  mergeWorkspaceSessionsFromHosts
} from '@/lib/workspace-session-host-split'
import { openUncommittedEntry } from '../right-sidebar/source-control/listing/open-uncommitted-entry'
import { shouldRetainExplicitSaveDraft } from './save/queue/editor-explicit-save-draft-hold'
import {
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './ash-external-change-real-file.test-fixture'
import { notifyEditorExternalFileChange } from './autosave/editor-autosave'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'
import { useEditorPanelSave } from './save/commands/useEditorPanelSave'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { EditorDiffFileSurface } from './EditorDiffFileSurface'
import { EditorEditFileSurface } from './EditorEditFileSurface'

const controlledDiffWrites = vi.hoisted(() => vi.fn<(text: string) => void>())
let widgetSave: Promise<boolean | void> | undefined

vi.mock('./diff/monaco-view/DiffViewer', async () => {
  const { useEffect, useRef, useState } = await import('react')
  // Pinned wrapper semantics: a same-model controlled modified change applies real edits and emits
  // through the modified model listener, unlike a plain fake textarea with props as its value.
  function ControlledModifiedEditor({
    editable,
    modifiedContent,
    modifiedModelKey,
    onSave,
    onContentChange
  }: {
    editable: boolean
    modifiedContent: string
    modifiedModelKey: string
    onSave?: (text: string) => boolean | void | Promise<boolean>
    onContentChange?: (text: string) => void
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
          controlledDiffWrites(modifiedContent)
          callback.current?.(modifiedContent)
        }
      }
    }, [editable, modifiedContent, modifiedModelKey])
    return (
      <textarea
        aria-label="Modified diff editor"
        readOnly={!editable}
        value={visible}
        onKeyDown={(event) => {
          // The shipped Diff widget's save shortcut forwards the modified model's current value.
          if (editable && event.ctrlKey && event.key === 's' && onSave) {
            widgetSave = Promise.resolve(onSave(event.currentTarget.value))
          }
        }}
        onChange={(event) => {
          const text = event.currentTarget.value
          model.current.text = text
          setVisible(text)
          callback.current?.(text)
        }}
      />
    )
  }
  return { default: ControlledModifiedEditor }
})

const id = 'explicit-save-editor'
const oldDisk = 'older disk text\n'
const firstSave = 'new snapshot first sent to disk\n'
let root: string
let path: string
let detach: () => void

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ash-editor-ctrl-save-'))
  path = join(root, 'notes.txt')
  await writeFile(path, oldDisk)
  openTestFileInWorkspace({ id, dir: root, path, baseline: oldDisk })
  useAppStore.setState({ settings: createGlobalSettingsFixture({ editorAutoSave: false }) })
  installFixtureFileBridge(path, () => {})
  detach = attachEditorAutosaveController(useAppStore)
})

afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  widgetSave = undefined
  detach?.()
  vi.restoreAllMocks()
  useAppStore.setState(useAppStore.getInitialState(), true)
  Reflect.deleteProperty(window, 'api')
  await rm(root, { recursive: true, force: true })
})

type ContentCache = Pick<
  ReturnType<typeof useEditorPanelContentState>,
  'fileContents' | 'diffContents'
>

type FixtureEditorProps = {
  fileId?: string
  heldInputCache?: ContentCache
  changesMode?: boolean
}

function useFixtureEditor({
  fileId = id,
  heldInputCache,
  changesMode = false
}: FixtureEditorProps = {}) {
  const openFiles = useAppStore((state) => state.openFiles)
  const activeFile = openFiles.find((file) => file.id === fileId) ?? null
  const draft = useAppStore((state) => state.editorDrafts[fileId])
  const liveCache = useEditorPanelContentState({
    activeFile,
    openFiles,
    isChangesMode: changesMode,
    gitStatusEntries: undefined,
    editorViewMode: changesMode ? { [fileId]: 'changes' } : {}
  })
  const inputCache = heldInputCache ?? liveCache
  const change = useEditorContentChangeHandler(inputCache)
  const { handleSave } = useEditorPanelSave({
    activeFile,
    openFiles,
    requestRenameForFile: () => {}
  })
  function textFrom(cache: ContentCache): string | undefined {
    if (activeFile?.mode === 'diff') {
      const diff = cache.diffContents[fileId]
      return diff?.kind === 'text' ? diff.modifiedContent : undefined
    }
    return cache.fileContents[fileId]?.content
  }
  return {
    loaded: textFrom(liveCache),
    inputCache,
    activeFile,
    draft,
    reloadContent: liveCache.reloadContent,
    inputBaseline: textFrom(inputCache),
    visibleContent: draft ?? textFrom(inputCache),
    change: (text: string) => change(activeFile, text),
    save: handleSave
  }
}

it('keeps Undo to the earlier displayed disk text when Ctrl+S finishes an older write', async () => {
  const startWrite = Promise.withResolvers<void>()
  const releaseWrite = Promise.withResolvers<void>()
  const write = window.api.fs.writeFile
  const writeGate = vi.spyOn(window.api.fs, 'writeFile').mockImplementation(async (args) => {
    startWrite.resolve()
    await releaseWrite.promise
    return write(args)
  })
  const { result } = renderHook(useFixtureEditor)
  await waitFor(() => expect(result.current.loaded).toBe(oldDisk))
  act(() => result.current.change(firstSave))
  expect(result.current.visibleContent).toBe(firstSave)
  let saving: Promise<boolean> | undefined
  try {
    await act(async () => {
      saving = result.current.save(firstSave)
      await startWrite.promise
    })
    act(() => result.current.change(oldDisk))
    expect(result.current.visibleContent).toBe(oldDisk)
    expect(await readFile(path, 'utf8')).toBe(oldDisk)
  } finally {
    await act(async () => {
      releaseWrite.resolve()
      await saving
    })
  }

  await expect(saving).resolves.toBe(true)
  expect(await readFile(path, 'utf8')).toBe(firstSave)
  expect(result.current.loaded).toBe(firstSave)
  expect(result.current.visibleContent).toBe(oldDisk)
  expect(useAppStore.getState().editorDrafts[id]).toBe(oldDisk)
  expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)
  expect(writeGate).toHaveBeenCalledOnce()

  await act(async () => {
    await expect(result.current.save(oldDisk)).resolves.toBe(true)
  })
  expect(await readFile(path, 'utf8')).toBe(oldDisk)
  expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
  expect(useAppStore.getState().editorDrafts[id]).toBeUndefined()
  expect(writeGate).toHaveBeenCalledTimes(2)

  // Without a pending Save, an ordinary Undo to the now-current disk text stays clean.
  act(() => {
    result.current.change(firstSave)
    result.current.change(oldDisk)
  })
  expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
  expect(useAppStore.getState().editorDrafts[id]).toBeUndefined()
  expect(writeGate).toHaveBeenCalledTimes(2)
})

function installFixtureGitDiff() {
  const diff = vi.fn<typeof window.api.git.diff>(async () => ({
    kind: 'text',
    originalContent: 'Git index text\n',
    modifiedContent: await readFile(path, 'utf8'),
    originalIsBinary: false,
    modifiedIsBinary: false
  }))
  Object.assign(window.api, { git: { diff } })
  return diff
}

function openUnstagedDiff(worktreeId = 'wt-1'): string {
  useAppStore.getState().closeFile(id, { captureRecentlyClosed: false })
  useAppStore.setState({ activeWorktreeId: worktreeId })
  installFixtureGitDiff()
  openUncommittedEntry(
    useAppStore.getState(),
    worktreeId,
    root,
    { path: 'notes.txt', status: 'modified', area: 'unstaged' },
    { preview: false }
  )
  const tab = useAppStore.getState().openFiles[0]
  expect(tab).toMatchObject({ mode: 'diff', diffSource: 'unstaged', filePath: path })
  return tab.id
}

it.each(['edit', 'unstaged diff'])(
  'keeps A typed after Save settles while the %s input still sees the previous baseline',
  async (mode) => {
    const fileId = mode === 'edit' ? id : openUnstagedDiff()
    const write = vi.spyOn(window.api.fs, 'writeFile')
    const props: FixtureEditorProps = { fileId }
    const { result, rerender } = renderHook(useFixtureEditor, { initialProps: props })
    await waitFor(() => expect(result.current.loaded).toBe(oldDisk))
    const heldInputCache = result.current.inputCache
    rerender({ ...props, heldInputCache })
    act(() => result.current.change(firstSave))
    await act(async () => {
      await expect(result.current.save(firstSave)).resolves.toBe(true)
    })

    expect(await readFile(path, 'utf8')).toBe(firstSave)
    expect(result.current.loaded).toBe(firstSave)
    expect(result.current.inputBaseline).toBe(oldDisk)
    expect(shouldRetainExplicitSaveDraft(useAppStore.getState, fileId)).toBe(false)
    expect(useAppStore.getState().openFiles[0]?.lastKnownDiskSignature).toBe(
      getDiskBaselineSignature(firstSave)
    )

    act(() => result.current.change(oldDisk))
    const pending = useAppStore.getState()
    expect({
      dirty: pending.openFiles[0]?.isDirty,
      draft: pending.editorDrafts[fileId]
    }).toEqual({ dirty: true, draft: oldDisk })
    rerender(props)
    expect(result.current.inputBaseline).toBe(firstSave)
    expect(result.current.visibleContent).toBe(oldDisk)
    expect(write).toHaveBeenCalledOnce()

    await act(async () => {
      await expect(result.current.save(oldDisk)).resolves.toBe(true)
    })
    expect(await readFile(path, 'utf8')).toBe(oldDisk)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
    expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
    expect(write).toHaveBeenCalledTimes(2)
  }
)

const ignoreDocument = async (): Promise<void> => {}

function ControlledDiffSaveFixture({
  fileId,
  changesMode = false
}: {
  fileId: string
  changesMode?: boolean
}) {
  const [heldInputCache, setHeldInputCache] = useState<ContentCache>()
  const fixture = useFixtureEditor({ fileId, heldInputCache, changesMode })
  if (!fixture.activeFile) {
    return null
  }
  const markdownDocuments = {
    markdownDocuments: [],
    openMarkdownDocument: ignoreDocument,
    onOpenDocLink: () => {},
    previewProps: { markdownDocuments: [], onOpenDocument: ignoreDocument },
    mdSave: fixture.save
  }
  const surface = {
    activeFile: fixture.activeFile,
    diffContent: fixture.inputCache.diffContents[fileId],
    editBuffer: fixture.draft,
    sideBySide: true,
    viewStateScopeId: fileId,
    diffViewStateKey: fileId,
    mdViewMode: 'source' as const,
    isMarkdown: false,
    showMarkdownTableOfContents: false,
    onCloseMarkdownTableOfContents: () => {},
    markdownAnnotationsEnabled: false,
    markdownDocuments,
    reloadContent: fixture.reloadContent
  }
  return (
    <>
      <button onClick={() => setHeldInputCache(fixture.inputCache)}>Delay diff cache</button>
      <button onClick={() => setHeldInputCache(undefined)}>Publish diff cache</button>
      <button onClick={() => void fixture.save(fixture.visibleContent ?? '')}>Save diff</button>
      <output data-testid="loaded-diff-text">{fixture.loaded}</output>
      <output data-testid="published-diff-baseline">{fixture.inputBaseline}</output>
      <Suspense fallback={null}>
        {changesMode ? (
          <EditorEditFileSurface
            {...surface}
            editorViewStateKey={fileId}
            pdfViewStateKey={fileId}
            pdfPreferenceKey={fileId}
            fileContent={fixture.inputCache.fileContents[fileId]}
            activeConflictEntry={null}
            monacoLanguage="plaintext"
            isMermaid={false}
            isCsv={false}
            isNotebook={false}
            inlineMarkdownRenderState={null}
            isChangesMode
            showMarkdownFrontmatter={false}
            pendingEditorReveal={null}
            getConflictNavigation={() => undefined}
            getMarkdownSourceLineOffset={() => 0}
            handleContentChange={fixture.change}
            handleDirtyStateHint={() => {}}
            handleSave={fixture.save}
          />
        ) : (
          <EditorDiffFileSurface
            {...surface}
            resolvedLanguage="plaintext"
            onContentChange={fixture.change}
            onSave={fixture.save}
          />
        )}
      </Suspense>
    </>
  )
}

it.each([false, true])(
  'does not feed stale controlled diff updates back into drafts (new genuine input: %s)',
  async (withNewInput) => {
    controlledDiffWrites.mockClear()
    const fileId = openUnstagedDiff()
    const write = vi.spyOn(window.api.fs, 'writeFile')
    render(<ControlledDiffSaveFixture fileId={fileId} />)
    const modified = await screen.findByRole('textbox', { name: 'Modified diff editor' })
    expect(modified).toHaveProperty('value', oldDisk)
    fireEvent.click(screen.getByRole('button', { name: 'Delay diff cache' }))
    fireEvent.change(modified, { target: { value: firstSave } })
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(firstSave)
    expect(modified).toHaveProperty('value', firstSave)
    expect(controlledDiffWrites).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Save diff' }))
    await waitFor(() => expect(screen.getByTestId('loaded-diff-text').textContent).toBe(firstSave))
    expect(await readFile(path, 'utf8')).toBe(firstSave)
    expect(screen.getByTestId('published-diff-baseline').textContent).toBe(oldDisk)
    expect(shouldRetainExplicitSaveDraft(useAppStore.getState, fileId)).toBe(false)
    expect(controlledDiffWrites).not.toHaveBeenCalled()
    expect(modified).toHaveProperty('value', firstSave)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
    expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()

    if (withNewInput) {
      fireEvent.change(modified, { target: { value: oldDisk } })
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(oldDisk)
      expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Publish diff cache' }))
    expect(screen.getByTestId('published-diff-baseline').textContent).toBe(firstSave)
    expect(modified).toHaveProperty('value', withNewInput ? oldDisk : firstSave)
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(withNewInput ? oldDisk : undefined)
    expect(write).toHaveBeenCalledOnce()
    if (withNewInput) {
      fireEvent.click(screen.getByRole('button', { name: 'Save diff' }))
      await waitFor(() => expect(screen.getByTestId('loaded-diff-text').textContent).toBe(oldDisk))
      expect(await readFile(path, 'utf8')).toBe(oldDisk)
      expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
      expect(write).toHaveBeenCalledTimes(2)
    }
  }
)

function notifyFixtureDiskChanged(): void {
  notifyEditorExternalFileChange({
    worktreeId: 'wt-1',
    worktreePath: root,
    relativePath: 'notes.txt',
    runtimeEnvironmentId: null
  })
}

it.each([false, true])(
  'never saves a Git refresh error from the Diff shortcut (late draft: %s)',
  async (editedDuringRead) => {
    const fileId = openUnstagedDiff()
    const write = vi.spyOn(window.api.fs, 'writeFile')
    const error = /Error loading diff:.*fixture Git refresh failed/
    const draft = editedDuringRead ? firstSave : undefined
    render(<ControlledDiffSaveFixture fileId={fileId} />)
    const modified = await screen.findByRole('textbox', { name: 'Modified diff editor' })
    expect(modified).toHaveProperty('value', oldDisk)
    expect(useAppStore.getState().openFiles[0]?.lastKnownDiskSignature).toBe(
      getDiskBaselineSignature(oldDisk)
    )
    expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()

    const readStarted = Promise.withResolvers<void>()
    const rejectRead = Promise.withResolvers<never>()
    vi.spyOn(window.api.git, 'diff').mockImplementationOnce(() => {
      readStarted.resolve()
      return rejectRead.promise
    })
    await act(async () => {
      notifyFixtureDiskChanged()
      await readStarted.promise
    })
    if (draft !== undefined) {
      fireEvent.change(modified, { target: { value: draft } })
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
    }
    await act(async () => {
      rejectRead.reject(new Error('fixture Git refresh failed'))
    })
    await waitFor(() =>
      expect(
        screen.queryAllByText(error).length + screen.queryAllByDisplayValue(error).length
      ).toBeGreaterThan(0)
    )
    const afterFailure = screen.queryByRole('textbox', { name: 'Modified diff editor' })
    if (afterFailure) {
      await act(async () => {
        fireEvent.keyDown(afterFailure, { key: 's', ctrlKey: true })
        await widgetSave
      })
    }

    expect(await readFile(path, 'utf8')).toBe(oldDisk)
    expect(write).not.toHaveBeenCalled()
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
    expect(afterFailure).toBeNull()
    if (draft !== undefined) {
      expect(screen.getByRole('textbox', { name: /Unsaved draft/ })).toHaveProperty(
        'readOnly',
        true
      )
      expect(screen.getByRole('textbox', { name: /Unsaved draft/ })).toHaveProperty('value', draft)
    } else {
      expect(screen.queryByRole('textbox', { name: /Unsaved draft/ })).toBeNull()
    }

    const newDisk = draft === undefined ? 'fresh working-tree comparison bytes\n' : oldDisk
    if (newDisk !== oldDisk) {
      await writeFile(path, newDisk)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const retried = await screen.findByRole('textbox', { name: 'Modified diff editor' })
    expect(retried).toHaveProperty('value', draft ?? newDisk)
    expect(screen.queryByText(error)).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(newDisk)
    expect(write).not.toHaveBeenCalled()
    if (draft === undefined) {
      fireEvent.change(retried, { target: { value: firstSave } })
    }
    await act(async () => {
      fireEvent.keyDown(retried, { key: 's', ctrlKey: true })
      await expect(widgetSave).resolves.toBe(true)
    })
    expect(write).toHaveBeenCalledOnce()
    expect(await readFile(path, 'utf8')).toBe(firstSave)
  }
)

it("retries a failed comparison in an edit tab's Changes view without reloading its source", async () => {
  const diff = installFixtureGitDiff()
  const read = vi.spyOn(window.api.fs, 'readFile')
  const write = vi.spyOn(window.api.fs, 'writeFile')
  render(<ControlledDiffSaveFixture fileId={id} changesMode />)
  const modified = await screen.findByRole('textbox', { name: 'Modified diff editor' })
  expect(modified).toHaveProperty('value', oldDisk)

  diff.mockRejectedValueOnce(new Error('fixture Changes comparison failed'))
  act(notifyFixtureDiskChanged)
  await screen.findByText(/Error loading diff:.*fixture Changes comparison failed/)
  expect(screen.queryByRole('textbox', { name: 'Modified diff editor' })).toBeNull()
  expect(await readFile(path, 'utf8')).toBe(oldDisk)
  const comparisons = diff.mock.calls.length
  const fileReads = read.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  const retried = await screen.findByRole('textbox', { name: 'Modified diff editor' })
  expect(retried).toHaveProperty('value', oldDisk)
  expect(diff).toHaveBeenCalledTimes(comparisons + 1)
  expect(diff).toHaveBeenLastCalledWith(expect.objectContaining({ compareAgainstHead: true }))
  expect(read).toHaveBeenCalledTimes(fileReads)
  expect(write).not.toHaveBeenCalled()
})

it('ignores a failed older comparison after a fresh Source Control reopen succeeds', async () => {
  const fileId = openUnstagedDiff()
  const write = vi.spyOn(window.api.fs, 'writeFile')
  render(<ControlledDiffSaveFixture fileId={fileId} />)
  const modified = await screen.findByRole('textbox', { name: 'Modified diff editor' })
  expect(modified).toHaveProperty('value', oldDisk)

  const readStarted = Promise.withResolvers<void>()
  const oldRead = Promise.withResolvers<never>()
  vi.spyOn(window.api.git, 'diff').mockImplementationOnce(() => {
    readStarted.resolve()
    return oldRead.promise
  })
  await act(async () => {
    notifyFixtureDiskChanged()
    await readStarted.promise
  })
  const freshDisk = 'fresh comparison after reopening\n'
  await writeFile(path, freshDisk)
  act(() =>
    openUncommittedEntry(
      useAppStore.getState(),
      'wt-1',
      root,
      { path: 'notes.txt', status: 'modified', area: 'unstaged' },
      { preview: false }
    )
  )
  await screen.findByDisplayValue(freshDisk.trim())
  await act(async () => oldRead.reject(new Error('late older Git refresh failed')))

  expect(screen.getByRole('textbox', { name: 'Modified diff editor' })).toHaveProperty(
    'value',
    freshDisk
  )
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
  expect(await readFile(path, 'utf8')).toBe(freshDisk)
  expect(write).not.toHaveBeenCalled()
})

it.each([
  'unchanged disk',
  'external text',
  'external binary',
  'no catalog',
  'same-path replacement',
  'authoritative removal'
] as const)(
  'keeps a neutral copy separate from Source after restart with %s',
  async (diskState) => {
    const worktreeId = `repo-1::${root}`
    const catalog = useAppStore.getState().worktreesByRepo
    useAppStore.setState({
      worktreesByRepo: {
        'repo-1': [{ ...catalog['repo-1'][0], id: worktreeId, instanceId: 'original-checkout' }]
      }
    })
    const fileId = openUnstagedDiff(worktreeId)
    const change = useAppStore.getState()
    change.openFile({
      filePath: path,
      relativePath: 'notes.txt',
      worktreeId,
      language: 'plaintext',
      mode: 'edit'
    })
    const sourceId = useAppStore.getState().openFiles.find((file) => file.mode === 'edit')!.id
    change.setLastKnownDiskSignature(sourceId, getDiskBaselineSignature(oldDisk))
    change.setEditorDraft(sourceId, 'independent Source edit')
    change.markFileDirty(sourceId, true)
    openUncommittedEntry(
      change,
      worktreeId,
      root,
      { path: 'notes.txt', status: 'modified', area: 'unstaged' },
      { preview: false }
    )
    const remoteWorktreeId = 'remote::/somewhere'
    change.openDiff(worktreeId, path, 'notes.txt', 'plaintext', true, { selection: 'none' })
    // Open and stage a second candidate in the same scope without replacing either dirty view.
    change.openDiff(worktreeId, join(root, 'clean.txt'), 'clean.txt', 'plaintext', false, {
      selection: 'none'
    })
    const write = vi.spyOn(window.api.fs, 'writeFile')
    const { repos, worktreesByRepo } = useAppStore.getState()
    const initialSession = buildWorkspaceSessionPayload(useAppStore.getState())
    const patch = vi
      .fn<(snapshot: WorkspaceSessionPatch) => Promise<void>>()
      .mockResolvedValue(undefined)
    Object.assign(window.api, {
      session: { patch },
      ui: { onWindowCloseRequested: () => () => {} }
    })
    useAppStore.setState({ workspaceSessionReady: true, hydrationSucceeded: true })
    function PersistingDiffFixture() {
      useAppSessionPersistence()
      return <ControlledDiffSaveFixture fileId={fileId} />
    }
    const initial = render(<PersistingDiffFixture />)
    const modified = await screen.findByRole('textbox', { name: 'Modified diff editor' })
    expect(modified).toHaveProperty('value', oldDisk)
    vi.useFakeTimers()
    fireEvent.change(modified, { target: { value: firstSave } })
    const { openFiles, editorDrafts } = useAppStore.getState()
    expect(openFiles.find((file) => file.id === fileId)?.isDirty).toBe(true)
    expect(editorDrafts[fileId]).toBe(firstSave)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(175)
    })
    expect(patch).toHaveBeenCalled()
    const latestDraft = 'latest unsaved text from the Changes editor\n'
    fireEvent.change(modified, { target: { value: latestDraft } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(175)
    })
    if (diskState === 'authoritative removal') {
      act(() => {
        expect(
          mergeFetchedWorktrees(useAppStore.setState, useAppStore.getState, {
            repoId: 'repo-1',
            hostId: 'local',
            ownerWasMissingAtStart: false,
            requestStartedWorktrees: worktreesByRepo['repo-1'],
            refresh: {
              status: 'admitted',
              executionHostId: 'local',
              result: { repoId: 'repo-1', source: 'git', authoritative: true, worktrees: [] }
            }
          })
        ).toBe('applied')
      })
      expect(useAppStore.getState().openFiles.some((file) => file.id === fileId)).toBe(false)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(175)
      })
      forgetAuthoritativelyRemovedWorktrees('local', [worktreeId])
    }
    const onDiskSession = workspaceSessionStateSchema.parse(
      JSON.parse(
        JSON.stringify(Object.assign({}, initialSession, ...patch.mock.calls.map(([p]) => p)))
      )
    )
    const saved = onDiskSession.localUnstagedDiffDraftsByWorktree
    expect(saved?.[worktreeId]).toEqual([
      expect.objectContaining({ filePath: path, dirtyDraftContent: latestDraft })
    ])
    if (diskState !== 'authoritative removal') {
      expect(onDiskSession.openFilesByWorktree?.[worktreeId]).toEqual([
        expect.objectContaining({ filePath: path, dirtyDraftContent: 'independent Source edit' })
      ])
    }
    expect(onDiskSession.activeFileIdByWorktree?.[worktreeId]).not.toBe(fileId)
    const full = buildWorkspaceSessionPayload(useAppStore.getState())
    expect(full.localUnstagedDiffDraftsByWorktree).toEqual(saved)
    const remote = 'runtime:other'
    const parts = splitWorkspaceSessionByHost(
      { ...full, tabsByWorktree: { ...full.tabsByWorktree, [remoteWorktreeId]: [] } },
      (id) => (id === remoteWorktreeId ? remote : 'local')
    )
    expect(parts[remote]).toBeDefined()
    expect(parts[remote]?.localUnstagedDiffDraftsByWorktree).toBeUndefined()
    expect(
      mergeWorkspaceSessionsFromHosts({
        ...parts,
        [remote]: {
          ...parts[remote]!,
          localUnstagedDiffDraftsByWorktree: { [worktreeId]: [] }
        }
      }).localUnstagedDiffDraftsByWorktree
    ).toEqual(saved)
    expect(await readFile(path, 'utf8')).toBe(oldDisk)
    expect(write).not.toHaveBeenCalled()

    initial.unmount()
    vi.useRealTimers()
    const currentDisk =
      diskState === 'external text'
        ? Buffer.from('new disk bytes')
        : diskState === 'external binary'
          ? Buffer.from([0, 255, 7])
          : Buffer.from(oldDisk)
    await writeFile(path, currentDisk)
    useAppStore.setState(useAppStore.getInitialState(), true)
    useAppStore.setState({
      repos,
      worktreesByRepo:
        diskState === 'no catalog' || diskState === 'authoritative removal'
          ? {}
          : diskState === 'same-path replacement'
            ? { 'repo-1': [{ ...worktreesByRepo['repo-1'][0], branch: 'refs/heads/replacement' }] }
            : worktreesByRepo
    })
    const startup = useAppStore.getState()
    startup.hydrateWorkspaceSession(onDiskSession)
    startup.hydrateTabsSession(onDiskSession)
    startup.hydrateEditorSession(onDiskSession)
    reconcileHydratedWorkspaceTabModels(onDiskSession, startup.reconcileWorktreeTabModels)
    const restored = useAppStore.getState()
    expect(restored.parkedLocalUnstagedDiffDrafts).toEqual(saved)
    expect(restored.openFiles.some((file) => file.mode === 'diff')).toBe(false)
    expect(restored.editorDrafts[fileId]).toBeUndefined()
    if (diskState !== 'authoritative removal') {
      const source = restored.openFiles.find(
        (file) => file.mode === 'edit' && file.filePath === path
      )
      expect(restored.editorDrafts[source!.id]).toBe('independent Source edit')
    }

    const copy = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.assign(window.api.ui, { writeClipboardText: copy })
    render(<RecoveredDiffDrafts />)
    fireEvent.click(screen.getByRole('button', { name: 'Review recovered drafts' }))
    expect(await screen.findByRole('dialog', { name: 'Recovered Changes drafts' })).not.toBeNull()
    const draft = screen.getByRole('textbox', { name: path })
    expect(draft).toHaveProperty('readOnly', true)
    expect(draft).toHaveProperty('value', latestDraft)
    expect(copy).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy draft' }))
    })
    expect(copy).toHaveBeenCalledExactlyOnceWith(latestDraft)

    // An explicit open with the historical path now loads its own clean disk view, not any copy.
    useAppStore.setState({ worktreesByRepo })
    openUncommittedEntry(useAppStore.getState(), worktreeId, root, {
      path: 'notes.txt',
      status: 'modified',
      area: 'unstaged'
    })
    expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
    expect(
      buildWorkspaceSessionPayload(useAppStore.getState()).localUnstagedDiffDraftsByWorktree
    ).toEqual(saved)
    expect(write).not.toHaveBeenCalled()
    expect(await readFile(path)).toEqual(currentDisk)
  }
)
