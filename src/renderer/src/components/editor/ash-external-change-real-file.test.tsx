// @vitest-environment happy-dom
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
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
import { ExternalFileChangeBanner } from './external-changes/ExternalFileChangeBanner'
import { waitForEditorBaselineRestamp } from './save/queue/editor-save-disk-precondition'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import { writeLocalTextFileWithDiskPrecondition } from '../../../../main/ipc/filesystem/local-disk-write-precondition'
import type { FileWriteDiskPrecondition } from '../../../../shared/file-write-disk-precondition'
import { makeWorktree, TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'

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
  function Panel() {
    const files = store((state) => state.openFiles)
    const file = files.find((tab) => tab.id === id)!
    const { fileContents, reloadContent } = useEditorPanelContentState({
      activeFile: file,
      openFiles: files,
      isChangesMode: false,
      gitStatusEntries: undefined,
      editorViewMode: {}
    })
    return (
      <>
        <output data-testid="loaded">{fileContents[id]?.content}</output>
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
    store.setState(store.getInitialState(), true)
    store.setState({
      activeWorktreeId: 'wt-1',
      repos: [{ ...TEST_REPO, id: 'repo-1', path: dir }],
      worktreesByRepo: {
        'repo-1': [makeWorktree({ id: 'wt-1', repoId: 'repo-1', path: dir, hostId: 'local' })]
      },
      openFiles: [
        {
          id,
          filePath: path,
          relativePath: 'notes.txt',
          worktreeId: 'wt-1',
          language: 'plaintext',
          mode: 'edit',
          isDirty: false,
          lastKnownDiskSignature: getDiskBaselineSignature(baseline)
        }
      ]
    })
    // Bridge only the disposable fixture to the actual main-process guarded writer.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        fs: {
          readFile: async ({ filePath }: { filePath: string }) => {
            expect(filePath).toBe(path)
            return { content: await disk(), isBinary: false }
          },
          writeFile: async ({
            filePath,
            content,
            diskPrecondition
          }: {
            filePath: string
            content: string
            diskPrecondition?: FileWriteDiskPrecondition
          }) => {
            expect(filePath).toBe(path)
            writeAttempts += 1
            return writeLocalTextFileWithDiskPrecondition(filePath, content, diskPrecondition)
          }
        }
      }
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
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(external)
    })
  }
  async function click(label: string) {
    const button = [...host.querySelectorAll('button')].find(
      (node) => node.textContent?.trim() === label
    )
    expect(button).toBeDefined()
    await act(async () =>
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    )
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
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(document.querySelector('[data-testid="comparison"]')?.textContent).toBe(
        `${external} | ${draft}`
      )
    })
    await assertPreserved()
  })
  it('reload clears the discarded draft without writing disk', async () => {
    await showConflict()
    const latest = 'latest disk\n'
    await writeFile(path, latest)
    await act(async () => {
      await click('Reload from Disk')
      await vi.waitFor(() =>
        expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(latest))
      )
    })
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(latest)
    })
    expect(store.getState().editorDrafts[id]).toBeUndefined()
    expect(live().isDirty).toBe(false)
    expect(await disk()).toBe(latest)
  })
  it('keep preserves both versions and rejects a later external write', async () => {
    await showConflict()
    await click('Keep My Edits')
    await act(async () => waitForEditorBaselineRestamp(id))
    await assertPreserved()
    expect(live().lastKnownDiskSignature).toBe(getDiskBaselineSignature(external))
    await writeFile(path, 'newer\n')
    await act(async () => {
      await expect(requestEditorFileSave({ fileId: id })).rejects.toThrow('changed on disk')
    })
    expect(await disk()).toBe('newer\n')
    expect(store.getState().editorDrafts[id]).toBe(draft)
  })
  it('keep authorizes a subsequent guarded save of the retained draft', async () => {
    await showConflict()
    await click('Keep My Edits')
    await act(async () => waitForEditorBaselineRestamp(id))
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
    await act(async () => waitForEditorBaselineRestamp(id))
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
