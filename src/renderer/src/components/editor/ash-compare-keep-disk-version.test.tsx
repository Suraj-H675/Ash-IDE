// @vitest-environment happy-dom
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, use, useLayoutEffect, useRef, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { readLocalFileContent } from '../../../../main/ipc/filesystem/filesystem-file-content-inspection'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { notifyEditorExternalFileChange, requestEditorFileSave } from './autosave/editor-autosave'
import { ExternalFileChangeBanner } from './external-changes/ExternalFileChangeBanner'
import type DiffViewerImplementation from './diff/monaco-view/DiffViewer'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { waitForModelBaselineRestamps } from './save/queue/editor-keep-baseline'
import {
  clickFixtureButton,
  holdNextFixtureRead,
  installFixtureFileBridge,
  openTestFileInWorkspace,
  waitForFixtureText
} from './ash-external-change-real-file.test-fixture'

let comparisonHold: Promise<void> | undefined
let comparisonModelReady = true
let comparisonOriginalOverride: string | undefined
let holdNewComparisonDiff = false
let updateDiff: (() => void) | undefined
let disposeFixtureWidget: (() => void) | undefined

vi.mock('./diff/monaco-view/DiffViewer', async (importOriginal) => {
  const { default: DiffViewer } = await importOriginal<{
    default: typeof DiffViewerImplementation
  }>()
  return {
    default: function DeferredDiffViewer(props: ComponentProps<typeof DiffViewer>) {
      if (comparisonHold) {
        use(comparisonHold)
      }
      return <DiffViewer {...props} />
    }
  }
})

vi.mock('@monaco-editor/react', () => ({ DiffEditor: FixtureMonacoDiff }))
vi.mock('monaco-editor', () => ({ editor: { MouseTargetType: { GUTTER_LINE_NUMBERS: 3 } } }))
vi.mock('@/lib/monaco-setup', () => ({
  monaco: { editor: { getModel: () => null }, Uri: { parse: (value: string) => value } }
}))
vi.mock('./useContextualCopySetup', () => ({
  useContextualCopySetup: () => ({ setupCopy: vi.fn(), toastNode: null })
}))

/** Keep production DiffViewer and its large-file branch; replace only the browser Monaco widget. */
function FixtureMonacoDiff({
  original,
  modified,
  onMount
}: {
  original: string
  modified: string
  onMount: (editor: object, monaco: object) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const current = useRef({ original, modified })
  current.current = { original, modified }
  const mount = useRef(onMount)
  useLayoutEffect(() => {
    const node = host.current!
    Object.defineProperties(node, { clientWidth: { value: 800 }, clientHeight: { value: 600 } })
    const deleted = new Set<() => void>()
    const diffUpdated = new Set<() => void>()
    // An existing widget keeps its previous diff result while the model text updates in place.
    let hasDiffResult = !holdNewComparisonDiff
    const listen = (set: Set<() => void>, cb: () => void) => {
      set.add(cb)
      return { dispose: () => set.delete(cb) }
    }
    const noEvent = () => ({ dispose: () => {} })
    const pane = {
      getRawOptions: () => ({}),
      updateOptions: () => {},
      render: () => {},
      onDidDispose: (cb: () => void) => listen(deleted, cb),
      onDidChangeConfiguration: noEvent,
      onWillChangeModel: noEvent,
      onDidChangeModel: noEvent,
      onDidLayoutChange: noEvent
    }
    const editor = {
      getContainerDomNode: () => node,
      getOriginalEditor: () => pane,
      getModifiedEditor: () => pane,
      getModel: () =>
        comparisonModelReady
          ? {
              original: { getValue: () => comparisonOriginalOverride ?? current.current.original },
              modified: { getValue: () => current.current.modified }
            }
          : null,
      getLineChanges: () => (comparisonModelReady && hasDiffResult ? [] : null),
      onDidUpdateDiff: (cb: () => void) => listen(diffUpdated, cb),
      onDidDispose: (cb: () => void) => listen(deleted, cb),
      saveViewState: () => null,
      focus: () => {}
    }
    updateDiff = () => {
      hasDiffResult = true
      diffUpdated.forEach((cb) => cb())
    }
    const dispose = () => {
      deleted.forEach((cb) => cb())
      deleted.clear()
    }
    disposeFixtureWidget = dispose
    mount.current(editor, {})
    return () => {
      dispose()
      updateDiff = undefined
      disposeFixtureWidget = undefined
    }
  }, [])
  return (
    <div ref={host} data-testid="comparison">
      {original} | {modified}
    </div>
  )
}

const id = 'compare-keep'
const original = 'original file\n'
const previewed = 'external version shown in Compare\n'
const newer = 'different external version never shown\n'
const draft = 'unsaved editor draft\n'
const live = () => useAppStore.getState().openFiles.find((file) => file.id === id)!

function Panel({ selectedId = id }: { selectedId?: string }) {
  const files = useAppStore((state) => state.openFiles)
  const file = files.find((tab) => tab.id === selectedId)!
  const { reloadContent } = useEditorPanelContentState({
    activeFile: file,
    openFiles: files,
    isChangesMode: false,
    gitStatusEntries: undefined,
    editorViewMode: {}
  })
  return file.externalMutation === 'changed' ? (
    <ExternalFileChangeBanner file={file} currentContent={draft} reloadContent={reloadContent} />
  ) : null
}

describe('Compare Keep respects the reviewed on-disk data', () => {
  let dir: string
  let path: string
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  let detach: () => void

  const notify = () =>
    notifyEditorExternalFileChange({
      worktreeId: 'wt-1',
      worktreePath: dir,
      relativePath: 'notes.txt'
    })

  beforeAll(async () => {
    await import('./diff/monaco-view/DiffViewer')
  })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ash-compare-keep-'))
    path = join(dir, 'notes.txt')
    await writeFile(path, original)
    openTestFileInWorkspace({ id, dir, path, baseline: original })
    installFixtureFileBridge(path, () => {})
    detach = attachEditorAutosaveController(useAppStore)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const state = useAppStore.getState()
    state.setEditorDraft(id, draft)
    state.markFileDirty(id, true)
    await writeFile(path, previewed)
    notify()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => root.render(<Panel />))
    await vi.waitFor(() => expect(live().operationProvenance).toBeDefined())
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    detach()
    useAppStore.setState(useAppStore.getInitialState(), true)
    Reflect.deleteProperty(window, 'api')
    vi.unstubAllGlobals()
    comparisonModelReady = true
    comparisonOriginalOverride = undefined
    holdNewComparisonDiff = false
    await rm(dir, { recursive: true, force: true })
  })

  async function openCompare() {
    await clickFixtureButton(host, 'Compare')
    await waitForFixtureText(document, 'comparison', `${previewed} | ${draft}`)
    await waitForCompareKeepEnabled()
  }

  function compareKeepButton() {
    const dialog = document.querySelector('[role="dialog"]')!
    return Array.from(dialog.querySelectorAll('button')).find(
      (button) => button.textContent === 'Keep My Edits'
    )!
  }

  async function waitForCompareKeepEnabled() {
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      })
      expect(compareKeepButton().disabled).toBe(false)
    })
  }

  async function clickCompareKeep() {
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    await clickFixtureButton(dialog!, 'Keep My Edits')
  }

  async function keepFromCompare() {
    await clickCompareKeep()
    await act(async () => waitForModelBaselineRestamps(useAppStore.getState(), id))
  }

  it('requires the comparison to display before Keep can authorize Save', async () => {
    const held = Promise.withResolvers<void>()
    comparisonHold = held.promise
    comparisonModelReady = false
    try {
      await clickFixtureButton(host, 'Compare')
      const dialog = document.querySelector('[role="dialog"]')!
      await vi.waitFor(() => expect(dialog.textContent).toContain('Loading comparison...'))
      const keep = compareKeepButton()
      expect(dialog.querySelector('[data-testid="comparison"]')).toBeNull()
      expect(keep.disabled).toBe(true)
      await act(async () => keep.click())
      expect(live().externalMutation).toBe('changed')
      expect(await readFile(path, 'utf8')).toBe(previewed)
    } finally {
      await act(async () => {
        comparisonHold = undefined
        held.resolve()
      })
    }
    await waitForFixtureText(document, 'comparison', `${previewed} | ${draft}`)
    expect(compareKeepButton().disabled).toBe(true)
    await act(async () => {
      comparisonModelReady = true
      comparisonOriginalOverride = 'stale Monaco model\n'
      updateDiff?.()
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
    expect(compareKeepButton().disabled).toBe(true)
    await act(async () => {
      comparisonOriginalOverride = undefined
      updateDiff?.()
    })
    await waitForCompareKeepEnabled()
    await keepFromCompare()
    await act(async () => requestEditorFileSave({ fileId: id }))
    expect(await readFile(path, 'utf8')).toBe(draft)
  })

  it('closes the comparison rather than carrying consent across a same-mounted tab switch', async () => {
    const otherId = 'compare-keep-other'
    const otherPath = join(dir, 'other.txt')
    const otherDraft = 'separate unsaved draft\n'
    await writeFile(otherPath, previewed)
    const firstRead = window.api.fs.readFile
    vi.spyOn(window.api.fs, 'readFile').mockImplementation((args) =>
      args.filePath === otherPath ? readLocalFileContent(otherPath) : firstRead(args)
    )
    await act(async () => {
      const state = useAppStore.getState()
      const { operationProvenance: _provenance, ...first } = live()
      useAppStore.setState({
        openFiles: [
          ...state.openFiles,
          { ...first, id: otherId, filePath: otherPath, relativePath: 'other.txt' }
        ]
      })
      state.setEditorDraft(otherId, otherDraft)
    })
    await openCompare()
    await act(async () => root.render(<Panel selectedId={otherId} />))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await clickFixtureButton(host, 'Compare')
    await waitForFixtureText(document, 'comparison', `${previewed} | ${otherDraft}`)
    await waitForCompareKeepEnabled()
    await act(async () => root.render(<Panel />))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(useAppStore.getState().editorDrafts).toMatchObject({
      [id]: draft,
      [otherId]: otherDraft
    })
    expect(await readFile(otherPath, 'utf8')).toBe(previewed)
  })

  it('does not use the previous computed diff to approve the current draft model', async () => {
    await openCompare()
    const latestDraft = 'new draft that still needs a fresh visible diff\n'
    holdNewComparisonDiff = true
    await act(async () => useAppStore.getState().setEditorDraft(id, latestDraft))
    await waitForFixtureText(document, 'comparison', `${previewed} | ${latestDraft}`)
    expect(compareKeepButton().disabled).toBe(true)
    await act(async () => updateDiff?.())
    await waitForCompareKeepEnabled()
    await keepFromCompare()
    await act(async () => requestEditorFileSave({ fileId: id }))
    expect(await readFile(path, 'utf8')).toBe(latestDraft)
  })

  it('withdraws consent when the approved comparison widget is disposed', async () => {
    await openCompare()
    await act(async () => disposeFixtureWidget?.())
    expect(compareKeepButton().disabled).toBe(true)
    expect(live().externalMutation).toBe('changed')
    expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
    expect(await readFile(path, 'utf8')).toBe(previewed)
  })

  it('retires a comparison across a batched close and reopen with the same file ID', async () => {
    await openCompare()
    const before = live()
    const beforeState = useAppStore.getState()
    const recordId = beforeState.editorBufferIdOf[id]
    const beforeViews = beforeState.editorBufferViews[recordId]
    await act(async () => {
      beforeState.closeFile(id)
      const current = useAppStore.getState()
      expect(current.openFiles.some((file) => file.id === id)).toBe(false)
      expect(current.openFile(before, { reopenId: id, preview: false })).toBe(id)
      current.setEditorDraft(id, draft)
      current.markFileDirty(id, true)
      current.setExternalMutation(id, 'changed')
    })
    const afterState = useAppStore.getState()
    expect(afterState.editorBufferIdOf[id]).toBe(recordId)
    expect(afterState.editorBufferViews[recordId]).not.toBe(beforeViews)
    expect(live().operationProvenance).toBe(before.operationProvenance)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
    expect(await readFile(path, 'utf8')).toBe(previewed)
    await openCompare()
  })

  it('cannot authorize Keep when the real large-diff fallback does not show the comparison', async () => {
    const oversized = 'line\n'.repeat(120_000)
    await writeFile(path, oversized)
    await clickFixtureButton(host, 'Compare')
    await vi.waitFor(() => expect(document.body.textContent).toContain('This diff is too large'))
    expect(document.querySelector('[data-testid="comparison"]')).toBeNull()
    expect(compareKeepButton().disabled).toBe(true)
    await act(async () => compareKeepButton().click())
    expect(live().externalMutation).toBe('changed')
    expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
    expect(await readFile(path, 'utf8')).toBe(oversized)
  })

  it.each([false, true])(
    'does not let regular Save overwrite unseen bytes after Compare Keep (watch notice: %s)',
    async (notice) => {
      await openCompare()
      await writeFile(path, newer)
      if (notice) {
        await act(async () => notify())
      }
      expect(live().externalMutation).toBe('changed')
      await waitForFixtureText(document, 'comparison', `${previewed} | ${draft}`)
      await keepFromCompare()
      expect(live().externalMutation).toBe('changed')

      let saved = false
      await act(async () => {
        saved = await requestEditorFileSave({ fileId: id }).then(
          () => true,
          () => false
        )
      })
      expect({
        saved,
        disk: await readFile(path, 'utf8'),
        draft: useAppStore.getState().editorDrafts[id]
      }).toEqual({ saved: false, disk: newer, draft })
    }
  )

  it('leaves the conflict and draft when it cannot verify the disk again', async () => {
    await openCompare()
    vi.spyOn(window.api.fs, 'readFile').mockRejectedValueOnce(new Error('verification read lost'))
    await keepFromCompare()
    expect(live().externalMutation).toBe('changed')
    expect(live().isDirty).toBe(true)
    expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
    expect(await readFile(path, 'utf8')).toBe(previewed)
  })

  it('rejects a queued Save when disk changes after Compare Keep began checking', async () => {
    await openCompare()
    const checking = holdNextFixtureRead(() => readFile(path, 'utf8'))
    try {
      await clickCompareKeep()
      await checking.captured
      const save = requestEditorFileSave({ fileId: id }).then(
        () => true,
        () => false
      )
      await writeFile(path, newer)
      await act(async () => {
        await checking.release()
        expect(await save).toBe(false)
      })
      expect(await readFile(path, 'utf8')).toBe(newer)
      expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
    } finally {
      await act(async () => checking.release())
    }
  })

  it('lets an unchanged reviewed version authorize an ordinary Save', async () => {
    await openCompare()
    await keepFromCompare()
    expect(live().externalMutation).toBeUndefined()
    expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(previewed))
    await act(async () => requestEditorFileSave({ fileId: id }))
    expect(await readFile(path, 'utf8')).toBe(draft)
    expect(live().isDirty).toBe(false)
  })
})
