// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Suspense } from 'react'
import { Toaster } from 'sonner'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { makeFolderWorkspace, TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'
import { openFileOfLayoutEditorView } from '@/store/slices/editor/tabs/open-file-layout-view'
import { getFileConnectionOwnerFromState } from '@/lib/connection-owner-resolution'
import { createProjectGroup } from '../../../../shared/project-groups'
import { buildEditorExternalWatchEventHandler } from '@/hooks/editor-external-watch-event-reconciliation'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import { openUncommittedEntry } from '../right-sidebar/source-control/listing/open-uncommitted-entry'
import {
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './ash-external-change-real-file.test-fixture'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { EditorDiffFileSurface } from './EditorDiffFileSurface'

vi.mock('./diff/monaco-view/DiffViewer', () => ({
  default: ({
    editable,
    modifiedContent,
    onContentChange
  }: {
    editable: boolean
    modifiedContent: string
    onContentChange?: (text: string) => void
  }) => (
    <textarea
      aria-label="Modified diff editor"
      readOnly={!editable}
      value={modifiedContent}
      onChange={(event) => onContentChange?.(event.currentTarget.value)}
    />
  )
}))

const ignoreDocument = async (): Promise<void> => {}
const doNotSave = async (): Promise<boolean> => false

function MountedDiff({ fileId }: { fileId: string }) {
  const openFiles = useAppStore((state) => state.openFiles)
  const activeFile = openFiles.find((file) => file.id === fileId) ?? null
  const draft = useAppStore((state) => state.editorDrafts[fileId])
  const cache = useEditorPanelContentState({
    activeFile,
    openFiles,
    isChangesMode: false,
    gitStatusEntries: undefined,
    editorViewMode: {}
  })
  const onChange = useEditorContentChangeHandler(cache)
  if (!activeFile) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <EditorDiffFileSurface
        activeFile={activeFile}
        diffContent={cache.diffContents[fileId]}
        editBuffer={draft}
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
          mdSave: doNotSave
        }}
        onContentChange={(text) => onChange(activeFile, text)}
        onSave={doNotSave}
        reloadContent={cache.reloadContent}
      />
    </Suspense>
  )
}

it.each(['read rejected', 'unverified text', 'older watcher receipt', 'retired panel'] as const)(
  'only discards a writable unstaged Diff draft for a fresh verified Reload: %s',
  async (outcome) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const root = await mkdtemp(join(tmpdir(), 'ash-diff-reload-'))
    const path = join(root, 'notes.txt')
    const baseline = 'original disk text\n'
    const draft = 'never saved draft\n'
    const outside = 'outside changes\n'
    const newer = 'newer outside changes\n'
    const release = Promise.withResolvers<void>()
    let detach: (() => void) | undefined
    const watcher = buildEditorExternalWatchEventHandler(() => ({
      worktreeId: 'wt-1',
      worktreePath: root,
      connectionId: undefined,
      runtimeEnvironmentId: null
    }))
    const externalWrite = async (text: string): Promise<void> => {
      await writeFile(path, text)
      await act(async () => {
        watcher.handleFsChanged({
          worktreePath: root,
          events: [{ kind: 'update', absolutePath: path }]
        })
      })
    }
    try {
      await writeFile(path, baseline)
      openTestFileInWorkspace({ id: 'setup', dir: root, path, baseline })
      useAppStore.getState().closeFile('setup', { captureRecentlyClosed: false })
      useAppStore.setState({
        activeWorktreeId: 'wt-1',
        settings: createGlobalSettingsFixture({ editorAutoSave: false })
      })
      const write = vi.fn()
      installFixtureFileBridge(path, write)
      detach = attachEditorAutosaveController(useAppStore)
      let reloadOutcome: typeof outcome | undefined
      const attempted = vi.fn()
      const diff = vi.fn<typeof window.api.git.diff>(async (args) => {
        const behavior = reloadOutcome
        if (behavior === 'read rejected') {
          attempted()
          throw new Error('test Git diff read failure')
        }
        const text = await readFile(path, 'utf8')
        if (behavior) {
          attempted()
        }
        if (behavior === 'older watcher receipt' || behavior === 'retired panel') {
          await release.promise
        }
        return {
          kind: 'text',
          originalContent: 'Git index text\n',
          modifiedContent: behavior === 'unverified text' ? '' : text,
          originalIsBinary: false,
          modifiedIsBinary: false,
          ...(args.freshWorkingTree === true && behavior !== 'unverified text'
            ? { verifiedWorkingTreeTextPath: path }
            : {})
        }
      })
      Object.assign(window.api, { git: { diff } })
      openUncommittedEntry(
        useAppStore.getState(),
        'wt-1',
        root,
        { path: 'notes.txt', status: 'modified', area: 'unstaged' },
        { preview: false }
      )
      const file = useAppStore.getState().openFiles[0]
      expect(file).toMatchObject({ mode: 'diff', diffSource: 'unstaged', filePath: path })
      const panel = render(<MountedDiff fileId={file.id} />)
      const modified = () => screen.getByRole('textbox', { name: 'Modified diff editor' })
      const live = () => useAppStore.getState().openFiles.find((item) => item.id === file.id)
      expect(await screen.findByRole('textbox', { name: 'Modified diff editor' })).toHaveProperty(
        'value',
        baseline
      )
      fireEvent.change(modified(), { target: { value: draft } })
      expect(useAppStore.getState().editorDrafts[file.id]).toBe(draft)
      await externalWrite(outside)
      expect(live()?.externalMutation).toBe('changed')
      reloadOutcome = outcome
      const clickReload = async (): Promise<void> => {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Reload from Disk' }))
        })
      }
      await clickReload()
      await waitFor(() => expect(attempted).toHaveBeenCalledTimes(1))
      expect(diff.mock.calls.at(-1)?.[0].freshWorkingTree).toBe(true)
      const expected = outcome === 'older watcher receipt' ? newer : outside
      if (outcome === 'older watcher receipt') {
        await externalWrite(newer)
        await act(async () => release.resolve())
      } else if (outcome === 'retired panel') {
        panel.unmount()
        await act(async () => release.resolve())
        reloadOutcome = undefined
        render(<MountedDiff fileId={file.id} />)
        await screen.findByRole('textbox', { name: 'Modified diff editor' })
      }
      expect(await readFile(path, 'utf8')).toBe(expected)
      expect(write).not.toHaveBeenCalled()
      expect(useAppStore.getState().editorDrafts[file.id]).toBe(draft)
      expect(live()).toMatchObject({ isDirty: true, externalMutation: 'changed' })
      expect(modified()).toHaveProperty('value', draft)

      reloadOutcome = undefined
      await clickReload()
      await waitFor(() => expect(modified()).toHaveProperty('value', expected))
      expect(useAppStore.getState().editorDrafts[file.id]).toBeUndefined()
      expect(live()?.isDirty).toBe(false)
      expect(live()?.externalMutation).toBeUndefined()
      expect(diff.mock.calls.at(-1)?.[0].freshWorkingTree).toBe(true)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(await readFile(path, 'utf8')).toBe(expected)
      expect(write).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      watcher.dispose()
      cleanup()
      detach?.()
      useAppStore.setState(useAppStore.getInitialState(), true)
      Reflect.deleteProperty(window, 'api')
      vi.unstubAllGlobals()
      await rm(root, { recursive: true, force: true })
    }
  }
)

it('does not admit a parent folder’s same-name file for a framed child Diff draft', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = await mkdtemp(join(tmpdir(), 'ash-diff-reload-owner-'))
  const child = join(root, 'child')
  const childFile = join(child, 'notes.txt')
  const parentFile = join(root, 'notes.txt')
  const folderId = 'folder:reload-folder'
  const childOriginal = 'child original\n'
  const childLatest = 'child latest\n'
  const parentBytes = 'unrelated parent file\n'
  const draft = 'unsaved child draft\n'
  const fileId = 'framed-child-diff'
  let detach: (() => void) | undefined
  const watcher = buildEditorExternalWatchEventHandler(() => ({
    worktreeId: folderId,
    worktreePath: child,
    connectionId: undefined,
    runtimeEnvironmentId: null
  }))
  try {
    await mkdir(child)
    await Promise.all([writeFile(childFile, childOriginal), writeFile(parentFile, parentBytes)])
    const group = createProjectGroup({ name: 'Mixed fixture', createdFrom: 'manual', tabOrder: 0 })
    useAppStore.setState(useAppStore.getInitialState(), true)
    useAppStore.setState({
      activeWorktreeId: folderId,
      folderWorkspaces: [
        makeFolderWorkspace({ id: 'reload-folder', projectGroupId: group.id, folderPath: root })
      ],
      projectGroups: [group],
      repos: [
        { ...TEST_REPO, id: 'parent', path: root, projectGroupId: group.id },
        { ...TEST_REPO, id: 'child', path: child, projectGroupId: group.id },
        {
          ...TEST_REPO,
          id: 'other-host',
          path: join(root, 'other'),
          projectGroupId: group.id,
          connectionId: 'unreachable-test-owner'
        }
      ],
      settings: createGlobalSettingsFixture({ editorAutoSave: false }),
      openFiles: [
        openFileOfLayoutEditorView(
          {
            view: { mode: 'diff', diffSource: 'unstaged' },
            file: {
              filePath: childFile,
              relativePath: 'notes.txt',
              language: 'plaintext',
              runtimeEnvironmentId: null
            }
          },
          { entityId: fileId, worktreeId: folderId }
        )
      ]
    })
    expect(
      getFileConnectionOwnerFromState(useAppStore.getState(), folderId, childFile)?.repo?.id
    ).toBe('child')
    const write = vi.fn()
    installFixtureFileBridge(childFile, write)
    detach = attachEditorAutosaveController(useAppStore)
    let wrongReply = true
    const diff = vi.fn<typeof window.api.git.diff>(async (args) => {
      const requested = join(args.worktreePath, args.filePath)
      const served = args.freshWorkingTree && wrongReply ? parentFile : requested
      expect([parentFile, childFile]).toContain(served)
      return {
        kind: 'text',
        originalContent: 'index version\n',
        modifiedContent: await readFile(served, 'utf8'),
        originalIsBinary: false,
        modifiedIsBinary: false,
        ...(args.freshWorkingTree ? { verifiedWorkingTreeTextPath: served } : {})
      }
    })
    Object.assign(window.api, { git: { diff } })

    render(
      <>
        <MountedDiff fileId={fileId} />
        <Toaster />
      </>
    )
    const modified = () => screen.getByRole('textbox', { name: 'Modified diff editor' })
    const live = () => useAppStore.getState().openFiles.find((item) => item.id === fileId)
    expect(await screen.findByRole('textbox', { name: 'Modified diff editor' })).toHaveProperty(
      'value',
      childOriginal
    )
    fireEvent.change(modified(), { target: { value: draft } })
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
    await writeFile(childFile, childLatest)
    await act(async () => {
      watcher.handleFsChanged({
        worktreePath: child,
        events: [{ kind: 'update', absolutePath: childFile }]
      })
    })
    expect(live()?.externalMutation).toBe('changed')
    const reload = async (): Promise<void> => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Reload from Disk' }))
      })
    }
    await reload()
    await waitFor(() => expect(diff.mock.calls.some(([args]) => args.freshWorkingTree)).toBe(true))
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(draft)
    expect(live()).toMatchObject({ isDirty: true, externalMutation: 'changed' })
    expect(modified()).toHaveProperty('value', draft)
    expect(
      await screen.findByText('Could not reload from disk. Your edits were kept.')
    ).toBeDefined()
    expect(diff.mock.calls.at(-1)?.[0]).toMatchObject({
      worktreePath: child,
      filePath: 'notes.txt',
      freshWorkingTree: true
    })
    expect(await readFile(parentFile, 'utf8')).toBe(parentBytes)
    expect(await readFile(childFile, 'utf8')).toBe(childLatest)

    wrongReply = false
    await reload()
    await waitFor(() => expect(modified()).toHaveProperty('value', childLatest))
    expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
    expect(live()?.isDirty).toBe(false)
    expect(live()?.externalMutation).toBeUndefined()
    expect(await readFile(parentFile, 'utf8')).toBe(parentBytes)
    expect(await readFile(childFile, 'utf8')).toBe(childLatest)
    expect(write).not.toHaveBeenCalled()
  } finally {
    watcher.dispose()
    cleanup()
    detach?.()
    useAppStore.setState(useAppStore.getInitialState(), true)
    Reflect.deleteProperty(window, 'api')
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})
