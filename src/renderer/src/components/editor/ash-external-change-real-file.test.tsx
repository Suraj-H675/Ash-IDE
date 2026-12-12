// @vitest-environment happy-dom
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
import { Toaster } from 'sonner'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import { useAppStore } from '@/store/index'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import {
  notifyEditorExternalFileChange,
  requestEditorFileSave,
  requestEditorSaveQuiesce
} from './autosave/editor-autosave'
import { registerEditorFrameFlush } from './save/flush/editor-pending-flush'
import { discardEditorFileChangesAndClose } from './save/flush/discard-editor-file-changes'
import { ExternalFileChangeBanner } from './external-changes/ExternalFileChangeBanner'
import { waitForModelBaselineRestamps } from './save/queue/editor-keep-baseline'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import {
  clickFixtureButton,
  deliverSecondFixtureConflict,
  holdNextFixtureRead,
  installFixtureFileBridge,
  openTestFileInWorkspace,
  waitForFixtureText
} from './ash-external-change-real-file.test-fixture'

// Monaco rendering is outside this source-level test; assert the actual comparison inputs.
vi.mock('./diff/monaco-view/DiffViewer', () => ({
  default: ({
    originalContent,
    modifiedContent
  }: {
    originalContent: string
    modifiedContent: string
  }) => (
    <div data-testid="comparison">
      {originalContent} | {modifiedContent}
    </div>
  )
}))

describe('external changes preserve real file and editor draft', () => {
  let dir: string
  let path: string
  const store = useAppStore
  let writeAttempts: number
  let detach: () => void
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  const id = 'draft'
  const baseline = 'original\n'
  const draft = 'unsaved\n'
  const external = 'external\n'
  const live = () => store.getState().openFiles.find((file) => file.id === id)!
  const disk = () => readFile(path, 'utf8')
  function Panel({ changes = false }: { changes?: boolean }) {
    const files = store((state) => state.openFiles)
    const file = files.find((tab) => tab.id === id)!
    const { fileContents, diffContents, reloadContent } = useEditorPanelContentState({
      activeFile: file,
      openFiles: files,
      isChangesMode: changes,
      gitStatusEntries: undefined,
      editorViewMode: changes ? { [id]: 'changes' } : {}
    })
    const diff = diffContents[id]
    return (
      <>
        <output data-testid="loaded">{fileContents[id]?.content}</output>
        <output data-testid="diff">
          {diff?.kind === 'text' ? diff.modifiedContent : undefined}
        </output>
        <ExternalFileChangeBanner
          file={file}
          currentContent={draft}
          reloadContent={reloadContent}
        />
      </>
    )
  }
  const assertPreserved = async () => {
    expect(await disk()).toBe(external)
    expect(store.getState().editorDrafts[id]).toBe(draft)
    expect(live().isDirty).toBe(true)
  }
  beforeEach(async () => {
    writeAttempts = 0
    dir = await mkdtemp(join(tmpdir(), 'ash-ed04-'))
    path = join(dir, 'notes.txt')
    await writeFile(path, baseline)
    openTestFileInWorkspace({ id, dir, path, baseline })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    installFixtureFileBridge(path, () => {
      writeAttempts += 1
    })
    detach = attachEditorAutosaveController(store)
    store.getState().setEditorDraft(id, draft)
    store.getState().markFileDirty(id, true)
    await writeFile(path, external)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount())
    }
    host?.remove()
    detach?.()
    store.setState(store.getInitialState(), true)
    Reflect.deleteProperty(window, 'api')
    vi.useRealTimers()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })
  async function showConflict() {
    notifyEditorExternalFileChange({
      worktreeId: 'wt-1',
      worktreePath: dir,
      relativePath: 'notes.txt'
    })
    expect(live().externalMutation).toBe('changed')
    await act(async () => {
      root.render(<Panel />)
    })
    await act(async () => {
      await vi.waitFor(() => expect(live().operationProvenance).toBeDefined())
    })
    await waitForFixtureText(host, 'loaded', external)
  }
  const click = (label: string) => clickFixtureButton(host, label)
  const holdNextDiskRead = () => holdNextFixtureRead(disk)
  async function notifySecondConflict(
    route: Parameters<typeof deliverSecondFixtureConflict>[3] = 'watcher notice'
  ) {
    const release = await deliverSecondFixtureConflict(dir, path, id, route)
    expect(live().externalMutation).toBe('changed')
    return release
  }
  it('rejects a stale save and compares without changing either version', async () => {
    await act(async () => {
      await expect(requestEditorFileSave({ fileId: id })).rejects.toThrow('changed on disk')
    })
    await assertPreserved()
    await showConflict()
    await act(async () => {
      await click('Compare')
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain('Disk version on the left')
      )
    })
    await waitForFixtureText(document, 'comparison', `${external} | ${draft}`)
    await assertPreserved()
  })
  function PanelWithToasts({ showPanel = true }: { showPanel?: boolean }) {
    return (
      <>
        <Toaster />
        {showPanel && <Panel />}
      </>
    )
  }
  async function showConflictWithToasts() {
    await showConflict()
    await act(async () => root.render(<PanelWithToasts />))
  }
  const undoButtons = () =>
    [...host.querySelectorAll('button')].filter((button) => button.textContent?.trim() === 'Undo')

  it('offers only the latest discarded draft when the same document is reloaded twice', async () => {
    await showConflictWithToasts()
    await click('Reload from Disk')
    await vi.waitFor(() => expect(undoButtons()).toHaveLength(1))
    const latestDraft = 'my newer edits'
    await act(async () => {
      store.getState().setEditorDraft(id, latestDraft)
      store.getState().markFileDirty(id, true)
      await notifySecondConflict()
    })
    await click('Reload from Disk')
    await vi.waitFor(() => expect(undoButtons()).toHaveLength(1))
    await act(async () => undoButtons()[0].click())
    expect(store.getState().editorDrafts[id]).toBe(latestDraft)
    expect(live().externalMutation).toBe('changed')
    expect(await disk()).toBe('second external version\n')
    expect(writeAttempts).toBe(0)
  })
  it.each(['close', 'discard'] as const)(
    'Reload Undo does not restore edits to a reopened tab after %s',
    async (how) => {
      await showConflictWithToasts()
      await click('Reload from Disk')
      await vi.waitFor(() => expect(undoButtons()).toHaveLength(1))
      const oldUndo = undoButtons()[0]
      await act(async () => root.render(<PanelWithToasts showPanel={false} />))
      await act(async () => {
        if (how === 'discard') {
          store.getState().setEditorDraft(id, 'later edit')
          store.getState().markFileDirty(id, true)
          await discardEditorFileChangesAndClose(id)
        } else {
          store.getState().closeFile(id)
        }
      })
      expect(live()).toBeUndefined()
      expect(
        store.getState().openFile(
          {
            filePath: path,
            relativePath: 'notes.txt',
            worktreeId: 'wt-1',
            language: 'plaintext',
            mode: 'edit'
          },
          { reopenId: id }
        )
      ).toBe(id)
      await act(async () => oldUndo.click())
      expect(store.getState().editorDrafts[id]).toBeUndefined()
      expect(live().isDirty).toBe(false)
      expect(await disk()).toBe(external)
      expect(writeAttempts).toBe(0)
    }
  )
  it('reload clears the discarded draft without writing disk', async () => {
    await showConflict()
    const latest = 'latest disk\n'
    await writeFile(path, latest)
    const read = vi.spyOn(window.api.fs, 'readFile')
    await act(async () => {
      await click('Reload from Disk')
      await vi.waitFor(() =>
        expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(latest))
      )
    })
    await waitForFixtureText(host, 'loaded', latest)
    expect(store.getState().editorDrafts[id]).toBeUndefined()
    expect(live().isDirty).toBe(false)
    expect(await disk()).toBe(latest)
    expect(read).toHaveBeenCalledTimes(1)
  })
  it.each(['missing', 'directory', 'binary'] as const)(
    'keeps the draft and the conflict if Reload no longer reads text: %s',
    async (replacement) => {
      await showConflictWithToasts()
      await rm(path)
      if (replacement === 'directory') {
        await mkdir(path)
      } else if (replacement === 'binary') {
        await writeFile(path, Buffer.from([0, 65, 10]))
      }
      await click('Reload from Disk')
      await vi.waitFor(() => expect(host.textContent).toContain('Could not reload from disk'))
      expect(host.textContent).not.toContain('Reloaded from disk')
      expect(store.getState().editorDrafts[id]).toBe(draft)
      expect(live().isDirty).toBe(true)
      expect(live().externalMutation).toBe('changed')
      expect(writeAttempts).toBe(0)

      if (replacement !== 'missing') {
        await rm(path, replacement === 'directory' ? { recursive: true } : undefined)
      }
      const restored = 'readable again\n'
      await writeFile(path, restored)
      await click('Reload from Disk')
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(restored)
      )
      expect(store.getState().editorDrafts[id]).toBeUndefined()
      expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(restored))
      expect(await disk()).toBe(restored)
      expect(writeAttempts).toBe(0)
    }
  )

  it.each([
    'edit',
    'watcher notice',
    'dirty file watcher',
    'self-write watcher',
    'self-move watcher',
    'delete watcher',
    'overflow watcher',
    'Keep My Edits'
  ] as const)('preserves a newer %s while an older conflict Reload is reading', async (newer) => {
    await showConflictWithToasts()
    const priorSignature = live().lastKnownDiskSignature
    const read = holdNextDiskRead()
    await click('Reload from Disk')
    await read.captured
    await assertPreserved()
    expect(undoButtons()).toHaveLength(0)
    let latest = draft
    const watched = newer !== 'edit' && newer !== 'Keep My Edits'
    let releaseEcho: (() => Promise<void>) | undefined
    if (newer === 'edit') {
      latest = 'a later edit'
      await act(async () => store.getState().setEditorDraft(id, latest))
    } else if (watched) {
      releaseEcho = await notifySecondConflict(newer)
    } else {
      await click('Keep My Edits')
      await waitForModelBaselineRestamps(store.getState(), id)
    }
    try {
      await act(async () => read.release())
      expect(store.getState().editorDrafts[id]).toBe(latest)
      expect(live().isDirty).toBe(true)
      expect(undoButtons()).toHaveLength(0)
      expect(writeAttempts).toBe(0)
      if (watched) {
        expect(live().lastKnownDiskSignature).toBe(priorSignature)
        expect(await disk()).toBe('second external version\n')
        expect(live().externalMutation).toBe('changed')
        const retry = releaseEcho && holdNextDiskRead()
        await click('Reload from Disk')
        await retry?.captured
        await releaseEcho?.()
        await act(async () => retry?.release())
        await waitForFixtureText(host, 'loaded', 'second external version\n')
        expect(store.getState().editorDrafts[id]).toBeUndefined()
      }
    } finally {
      await releaseEcho?.()
    }
  })

  it('uses only the latest explicit Reload when two reads overlap', async () => {
    await showConflictWithToasts()
    const olderRead = holdNextDiskRead()
    await click('Reload from Disk')
    await olderRead.captured
    await assertPreserved()

    const latest = 'new bytes for the second Reload\n'
    await writeFile(path, latest)
    await click('Reload from Disk')
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(latest)
    )
    await act(async () => olderRead.release())

    expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(latest)
    expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(latest))
    expect(store.getState().editorDrafts[id]).toBeUndefined()
    expect(undoButtons()).toHaveLength(1)
    expect(await disk()).toBe(latest)
    expect(writeAttempts).toBe(0)
  })

  it('cannot discard a draft when the Reload panel retires during its read', async () => {
    await showConflictWithToasts()
    const read = holdNextDiskRead()
    await click('Reload from Disk')
    await read.captured
    await act(async () => root.render(<PanelWithToasts showPanel={false} />))
    await act(async () => read.release())

    await assertPreserved()
    expect(live().externalMutation).toBe('changed')
    expect(undoButtons()).toHaveLength(0)
    expect(writeAttempts).toBe(0)
    await act(async () => root.render(<PanelWithToasts />))
    await click('Reload from Disk')
    await vi.waitFor(() => expect(undoButtons()).toHaveLength(1))
    expect(store.getState().editorDrafts[id]).toBeUndefined()
  })

  it.each(['mounted', 'unmounted'] as const)(
    'a slow watcher read cannot undo a save (%s panel)',
    async (panel) => {
      await showConflict()
      await act(async () => {
        await click('Reload from Disk')
        await vi.waitFor(() =>
          expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(external))
        )
      })
      // Hold just the watcher's disk snapshot; subsequent save/precondition reads must run normally.
      const snapshot = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      vi.spyOn(window.api.fs, 'readFile').mockImplementationOnce(async () => {
        const content = await disk()
        snapshot.resolve()
        await release.promise
        return { content, isBinary: false }
      })
      await act(async () => {
        notifyEditorExternalFileChange({
          worktreeId: 'wt-1',
          worktreePath: dir,
          relativePath: 'notes.txt'
        })
        await snapshot.promise
      })
      if (panel === 'unmounted') {
        await act(async () => root.render(null))
      }
      await act(async () => {
        store.getState().setEditorDraft(id, draft)
        store.getState().markFileDirty(id, true)
        await requestEditorFileSave({ fileId: id })
      })
      expect(await disk()).toBe(draft)
      expect(live().isDirty).toBe(false)
      expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(draft))
      await act(async () => release.resolve())
      if (panel === 'mounted') {
        expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(draft)
      }
      expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(draft))
      await act(async () => {
        store.getState().setEditorDraft(id, 'second edit')
        store.getState().markFileDirty(id, true)
        await requestEditorFileSave({ fileId: id })
      })
      expect(await disk()).toBe('second edit')
    }
  )
  it.each(['changes', 'unmounted unstaged'] as const)(
    'preserves the saved version when the first %s diff read finishes late',
    async (view) => {
      const snapshot = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const readDiff = async () => ({
        kind: 'text' as const,
        originalContent: baseline,
        modifiedContent: await disk(),
        originalIsBinary: false,
        modifiedIsBinary: false
      })
      const diff = vi.fn(readDiff).mockImplementationOnce(async () => {
        const initial = await readDiff()
        snapshot.resolve()
        await release.promise
        return initial
      })
      Object.defineProperty(window.api, 'git', { configurable: true, value: { diff } })
      if (view === 'unmounted unstaged') {
        store.setState({ openFiles: [{ ...live(), mode: 'diff', diffSource: 'unstaged' }] })
      }
      await act(async () => root.render(<Panel changes={view === 'changes'} />))
      await snapshot.promise
      // Keep the file open in the store when the editor panel is replaced by another surface.
      if (view === 'unmounted unstaged') {
        await act(async () => root.render(null))
      }
      await act(async () => {
        await requestEditorFileSave({ fileId: id, overwrite: true })
      })
      expect(await disk()).toBe(draft)
      await act(async () => release.resolve())
      if (view === 'changes') {
        await vi.waitFor(() =>
          expect(host.querySelector('[data-testid="diff"]')?.textContent).toBe(draft)
        )
      }
      expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(draft))
      expect(live().isDirty).toBe(false)
    }
  )
  it('keep preserves both versions and rejects a later external write', async () => {
    await showConflict()
    await click('Keep My Edits')
    await act(async () => waitForModelBaselineRestamps(store.getState(), id))
    await assertPreserved()
    expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(external))
    await writeFile(path, 'newer\n')
    await act(async () => {
      await expect(requestEditorFileSave({ fileId: id })).rejects.toThrow('changed on disk')
    })
    expect(await disk()).toBe('newer\n')
    expect(store.getState().editorDrafts[id]).toBe(draft)
  })
  it.each(['Keep My Edits', 'Reload from Disk'] as const)(
    'a later %s supersedes an older Keep disk snapshot',
    async (decision) => {
      await showConflict()
      const first = holdNextDiskRead()
      await click('Keep My Edits')
      await first.captured
      const newest = 'second external version\n'
      await notifySecondConflict()
      await click(decision)
      await act(async () => waitForModelBaselineRestamps(store.getState(), id))
      await vi.waitFor(() =>
        expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(newest))
      )
      await act(async () => first.release())
      expect(await disk()).toBe(newest)
      expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(newest))
      if (decision === 'Reload from Disk') {
        expect(live().isDirty).toBe(false)
        expect(store.getState().editorDrafts[id]).toBeUndefined()
        return
      }
      expect(store.getState().editorDrafts[id]).toBe(draft)
      await act(async () => requestEditorFileSave({ fileId: id }))
      expect(await disk()).toBe(draft)
      expect(live().isDirty).toBe(false)
    }
  )
  it.each([
    ['Save', 'first'],
    ['Save', 'second'],
    ['autosave', 'first'],
    ['autosave', 'second']
  ] as const)(
    'an already queued %s follows the latest Keep when the %s read finishes first',
    async (trigger, firstToFinish) => {
      await showConflict()
      const first = holdNextDiskRead()
      await click('Keep My Edits')
      await first.captured
      if (trigger === 'autosave') {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await act(async () => {
          store.setState({
            settings: createGlobalSettingsFixture({
              editorAutoSave: true,
              editorAutoSaveDelayMs: 5_000
            })
          })
          await vi.advanceTimersByTimeAsync(5_000)
        })
        vi.useRealTimers()
      }
      const completion =
        trigger === 'autosave'
          ? requestEditorSaveQuiesce({ fileId: id })
          : requestEditorFileSave({ fileId: id })
      const saved = completion.then(
        () => 'written',
        (error: Error) => error.message
      )
      await notifySecondConflict()
      const second = holdNextDiskRead()
      await click('Keep My Edits')
      await second.captured
      try {
        if (firstToFinish === 'first') {
          await act(async () => first.release())
          expect(writeAttempts).toBe(0)
        }
        await act(async () => second.release())
        // The latest consent must let the waiting save finish even with the older read outstanding.
        await vi.waitFor(() => expect(live().isDirty).toBe(false))
        expect(await saved).toBe('written')
        expect(writeAttempts).toBe(1)
        expect(await disk()).toBe(draft)
        expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(draft))
      } finally {
        await act(async () => {
          first.release()
          second.release()
          await saved
        })
      }
    }
  )

  it('a guarded Save follows a new Keep while its editor frame is flushing', async () => {
    await showConflict()
    await click('Keep My Edits')
    await waitForModelBaselineRestamps(store.getState(), id)
    const entered = Promise.withResolvers<void>()
    const flush = Promise.withResolvers<boolean>()
    const unregister = registerEditorFrameFlush(id, () => {
      entered.resolve()
      return flush.promise
    })
    const saved = requestEditorFileSave({ fileId: id }).then(
      () => true,
      () => false
    )
    await entered.promise
    await notifySecondConflict()
    const second = holdNextDiskRead()
    try {
      await click('Keep My Edits')
      await second.captured
      await act(async () => flush.resolve(true))
      expect(writeAttempts).toBe(0)
      await act(async () => second.release())
      expect(await saved).toBe(true)
      expect(writeAttempts).toBe(1)
      expect(await disk()).toBe(draft)
    } finally {
      unregister()
      flush.resolve(true)
      second.release()
      await saved
    }
  })

  it('a late stale-write refusal cannot restore a conflict dismissed by a newer Keep', async () => {
    await showConflict()
    const checked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const write = window.api.fs.writeFile
    vi.spyOn(window.api.fs, 'writeFile').mockImplementationOnce(async (args) => {
      const response = await write(args)
      checked.resolve()
      await release.promise
      return response
    })
    const saved = requestEditorFileSave({ fileId: id }).then(
      () => true,
      () => false
    )
    try {
      await checked.promise
      await click('Keep My Edits')
      await waitForModelBaselineRestamps(store.getState(), id)
      await act(async () => release.resolve())
      expect(await saved).toBe(false)
      expect(live().externalMutation).toBeUndefined()
      await assertPreserved()
      await act(async () => requestEditorFileSave({ fileId: id }))
      expect(await disk()).toBe(draft)
    } finally {
      release.resolve()
      await saved
    }
  })

  it('a superseded queued Overwrite cannot overwrite a third external version after Keep', async () => {
    await showConflict()
    const first = holdNextDiskRead()
    await click('Keep My Edits')
    await first.captured
    await notifySecondConflict()
    await click('Overwrite')
    const second = holdNextDiskRead()
    try {
      await click('Keep My Edits')
      await second.captured
      await writeFile(path, 'third external version')
      await act(async () => {
        second.release()
        await requestEditorSaveQuiesce({ fileId: id })
      })
      expect(writeAttempts).toBe(0)
      expect(await disk()).toBe('third external version')
      expect(store.getState().editorDrafts[id]).toBe(draft)
      expect(live().isDirty).toBe(true)
    } finally {
      await act(async () => {
        first.release()
        second.release()
        await requestEditorSaveQuiesce({ fileId: id })
      })
    }
  })
  it('Reload retires an earlier Overwrite still queued behind a Keep read', async () => {
    await showConflict()
    const first = holdNextDiskRead()
    await click('Keep My Edits')
    await first.captured
    try {
      await notifySecondConflict()
      await click('Overwrite')
      expect(writeAttempts).toBe(0)
      const drained = requestEditorSaveQuiesce({ fileId: id })
      await click('Reload from Disk')
      await act(async () => drained)
      expect(writeAttempts).toBe(0)
      const reloaded = 'second external version\n'
      expect(await disk()).toBe(reloaded)
      await vi.waitFor(() =>
        expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(reloaded))
      )
      await act(async () => first.release())
      expect(writeAttempts).toBe(0)
      expect(store.getState().editorDrafts[id]).toBeUndefined()
      expect(live().isDirty).toBe(false)
      // A new edit and Save after Reload belong to the new decision, not the discarded write.
      await act(async () => {
        store.getState().setEditorDraft(id, 'edited after reload')
        store.getState().markFileDirty(id, true)
        await requestEditorFileSave({ fileId: id })
      })
      expect(writeAttempts).toBe(1)
      expect(await disk()).toBe('edited after reload')
    } finally {
      await act(async () => first.release())
    }
  })
  it('a pending Keep cannot restamp a new tab reopened with the same ID after Don’t Save', async () => {
    await showConflict()
    const first = holdNextDiskRead()
    await click('Keep My Edits')
    await first.captured
    try {
      await act(async () => root.render(null))
      await discardEditorFileChangesAndClose(id)
      expect(live()).toBeUndefined()
      const newest = 'disk when reopened\n'
      await writeFile(path, newest)
      expect(
        store.getState().openFile(
          {
            filePath: path,
            worktreeId: 'wt-1',
            language: 'plaintext',
            relativePath: 'notes.txt',
            mode: 'edit'
          },
          { reopenId: id }
        )
      ).toBe(id)
      await act(async () => root.render(<Panel />))
      await vi.waitFor(() =>
        expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(newest))
      )
      await act(async () => first.release())
      expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(newest))
      expect(await disk()).toBe(newest)
      expect(writeAttempts).toBe(0)
    } finally {
      await act(async () => first.release())
    }
  })
  it('a pending Keep still belongs to a surviving view of the same buffer', async () => {
    await showConflict()
    const peerId = 'second-view'
    await act(async () => {
      store.setState({
        openFiles: [...store.getState().openFiles, { ...live(), id: peerId, isDirty: false }]
      })
      store.getState().setEditorDraft(peerId, draft)
    })
    expect(store.getState().editorBufferIdOf[peerId]).toBe(store.getState().editorBufferIdOf[id])
    const first = holdNextDiskRead()
    await click('Keep My Edits')
    await first.captured
    try {
      await act(async () => root.render(null))
      store.getState().closeFile(id)
      expect(live()).toBeUndefined()
      const peer = () => store.getState().openFiles.find((file) => file.id === peerId)
      expect(peer()?.isDirty).toBe(true)
      await act(async () => {
        first.release()
        await waitForModelBaselineRestamps(store.getState(), peerId)
      })
      expect(peer()?.lastKnownDiskSignature).toBe(getDiskBaselineSignature(external))
      await requestEditorFileSave({ fileId: peerId })
      expect(await disk()).toBe(draft)
      expect(peer()?.isDirty).toBe(false)
    } finally {
      await act(async () => first.release())
    }
  })
  it('keep authorizes a subsequent guarded save of the retained draft', async () => {
    await showConflict()
    await click('Keep My Edits')
    await act(async () => waitForModelBaselineRestamps(store.getState(), id))
    await assertPreserved()
    await act(async () => requestEditorFileSave({ fileId: id }))
    expect(await disk()).toBe(draft)
    expect(live().isDirty).toBe(false)
  })
  it('timed autosave rejects an unseen external change and suspends further writes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    store.setState({
      settings: createGlobalSettingsFixture({ editorAutoSave: true, editorAutoSaveDelayMs: 250 })
    })
    await vi.advanceTimersByTimeAsync(250)
    await requestEditorSaveQuiesce({ fileId: id })
    expect(live().externalMutation).toBe('changed')
    expect(writeAttempts).toBe(1)
    await assertPreserved()
    await vi.advanceTimersByTimeAsync(1000)
    expect(writeAttempts).toBe(1)
    await assertPreserved()
  })
  it('timed autosave waits for Keep consent during a delivered conflict', async () => {
    await showConflict()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(async () => {
      store.setState({
        settings: createGlobalSettingsFixture({ editorAutoSave: true, editorAutoSaveDelayMs: 250 })
      })
      await vi.advanceTimersByTimeAsync(1000)
      await requestEditorSaveQuiesce({ fileId: id })
    })
    expect(live().externalMutation).toBe('changed')
    expect(writeAttempts).toBe(0)
    await assertPreserved()
    await click('Keep My Edits')
    await act(async () => waitForModelBaselineRestamps(store.getState(), id))
    await assertPreserved()
    expect(writeAttempts).toBe(0)
    expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(external))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
      await requestEditorSaveQuiesce({ fileId: id })
    })
    expect(writeAttempts).toBe(1)
    expect(await disk()).toBe(draft)
    expect(live().isDirty).toBe(false)
  })
  it('explicit overwrite writes the draft', async () => {
    await showConflict()
    await click('Overwrite')
    await act(async () => {
      await vi.waitFor(async () => expect(await disk()).toBe(draft))
      await vi.waitFor(() => expect(live().isDirty).toBe(false))
    })
  })
})
