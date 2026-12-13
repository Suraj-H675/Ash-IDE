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
import { openUncommittedEntry } from '../right-sidebar/source-control/listing/open-uncommitted-entry'
import { shouldRetainExplicitSaveDraft } from './save/queue/editor-explicit-save-draft-hold'
import {
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './ash-external-change-real-file.test-fixture'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'
import { useEditorPanelSave } from './save/commands/useEditorPanelSave'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { EditorDiffFileSurface } from './EditorDiffFileSurface'

const controlledDiffWrites = vi.hoisted(() => vi.fn<(text: string) => void>())

vi.mock('./diff/monaco-view/DiffViewer', async () => {
  const { useEffect, useRef, useState } = await import('react')
  // Pinned wrapper semantics: a same-model controlled modified change applies real edits and emits
  // through the modified model listener, unlike a plain fake textarea with props as its value.
  function ControlledModifiedEditor({
    editable,
    modifiedContent,
    modifiedModelKey,
    onContentChange
  }: {
    editable: boolean
    modifiedContent: string
    modifiedModelKey: string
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

type FixtureEditorProps = { fileId?: string; heldInputCache?: ContentCache }

function useFixtureEditor({ fileId = id, heldInputCache }: FixtureEditorProps = {}) {
  const openFiles = useAppStore((state) => state.openFiles)
  const activeFile = openFiles.find((file) => file.id === fileId) ?? null
  const draft = useAppStore((state) => state.editorDrafts[fileId])
  const liveCache = useEditorPanelContentState({
    activeFile,
    openFiles,
    isChangesMode: false,
    gitStatusEntries: undefined,
    editorViewMode: {}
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

function openUnstagedDiff(): string {
  useAppStore.getState().closeFile(id, { captureRecentlyClosed: false })
  useAppStore.setState({ activeWorktreeId: 'wt-1' })
  const diff = vi.fn<typeof window.api.git.diff>(async () => ({
    kind: 'text',
    originalContent: 'Git index text\n',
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

function ControlledDiffSaveFixture({ fileId }: { fileId: string }) {
  const [heldInputCache, setHeldInputCache] = useState<ContentCache>()
  const fixture = useFixtureEditor({ fileId, heldInputCache })
  if (!fixture.activeFile) {
    return null
  }
  return (
    <>
      <button onClick={() => setHeldInputCache(fixture.inputCache)}>Delay diff cache</button>
      <button onClick={() => setHeldInputCache(undefined)}>Publish diff cache</button>
      <button onClick={() => void fixture.save(fixture.visibleContent ?? '')}>Save diff</button>
      <output data-testid="loaded-diff-text">{fixture.loaded}</output>
      <output data-testid="published-diff-baseline">{fixture.inputBaseline}</output>
      <Suspense fallback={null}>
        <EditorDiffFileSurface
          activeFile={fixture.activeFile}
          diffContent={fixture.inputCache.diffContents[fileId]}
          editBuffer={fixture.draft}
          resolvedLanguage="plaintext"
          sideBySide
          viewStateScopeId={fileId}
          diffViewStateKey={fileId}
          mdViewMode="source"
          isMarkdown={false}
          showMarkdownTableOfContents={false}
          onCloseMarkdownTableOfContents={() => {}}
          markdownAnnotationsEnabled={false}
          markdownDocuments={{
            markdownDocuments: [],
            openMarkdownDocument: ignoreDocument,
            onOpenDocLink: () => {},
            previewProps: { markdownDocuments: [], onOpenDocument: ignoreDocument },
            mdSave: fixture.save
          }}
          onContentChange={fixture.change}
          onSave={fixture.save}
          reloadContent={fixture.reloadContent}
        />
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
