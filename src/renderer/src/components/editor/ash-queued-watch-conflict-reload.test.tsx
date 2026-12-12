// @vitest-environment happy-dom
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { buildEditorExternalWatchEventHandler } from '@/hooks/editor-external-watch-event-reconciliation'
import { ORCA_EDITOR_EXTERNAL_FILE_CHANGE_EVENT } from './autosave/editor-autosave'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { ExternalFileChangeBanner } from './external-changes/ExternalFileChangeBanner'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import {
  clickFixtureButton,
  holdNextFixtureRead,
  installFixtureFileBridge,
  openTestFileInWorkspace,
  waitForFixtureText
} from './ash-external-change-real-file.test-fixture'

const id = 'queued-reload'
const original = 'original disk text\n'
const newest = 'newest disk text\n'
const draft = 'new unsaved edit\n'

function Panel({ changes }: { changes: boolean }) {
  const files = useAppStore((state) => state.openFiles)
  const editBuffer = useAppStore((state) => state.editorDrafts[id])
  const file = files.find((view) => view.id === id)!
  const { fileContents, diffContents, reloadContent } = useEditorPanelContentState({
    activeFile: file,
    openFiles: files,
    isChangesMode: changes,
    gitStatusEntries: undefined,
    editorViewMode: changes ? { [id]: 'changes' } : {}
  })
  const result = diffContents[id]
  return (
    <>
      <output data-testid="loaded">{fileContents[id]?.content}</output>
      <output data-testid="comparison">
        {result?.kind === 'text' ? result.modifiedContent : undefined}
      </output>
      {file.externalMutation === 'changed' && (
        <ExternalFileChangeBanner
          file={file}
          currentContent={editBuffer ?? fileContents[id]?.content ?? ''}
          reloadContent={reloadContent}
        />
      )}
    </>
  )
}

describe('queued watcher refresh preserves a newer conflict Reload', () => {
  let dir: string
  let path: string
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  let detach: () => void
  let writes: number
  let watcher: ReturnType<typeof buildEditorExternalWatchEventHandler>
  const disk = () => readFile(path, 'utf8')
  const tab = () => useAppStore.getState().openFiles.find((file) => file.id === id)!
  const readDiff = async () => ({
    kind: 'text' as const,
    originalContent: original,
    modifiedContent: await disk(),
    originalIsBinary: false as const,
    modifiedIsBinary: false as const
  })
  const diff = vi.fn(readDiff)
  const watchUpdate = () =>
    watcher.handleFsChanged({ worktreePath: dir, events: [{ kind: 'update', absolutePath: path }] })

  beforeEach(async () => {
    writes = 0
    diff.mockReset()
    dir = await mkdtemp(join(tmpdir(), 'ash-queued-reload-'))
    path = join(dir, 'notes.txt')
    await writeFile(path, original)
    openTestFileInWorkspace({ id, dir, path, baseline: original })
    installFixtureFileBridge(path, () => {
      writes += 1
    })
    Object.defineProperty(window.api, 'git', { configurable: true, value: { diff } })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    watcher = buildEditorExternalWatchEventHandler(() => ({
      worktreeId: 'wt-1',
      worktreePath: dir,
      connectionId: undefined,
      runtimeEnvironmentId: null
    }))
    detach = attachEditorAutosaveController(useAppStore)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    watcher.dispose()
    detach()
    useAppStore.setState(useAppStore.getInitialState(), true)
    Reflect.deleteProperty(window, 'api')
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  async function deliverCleanWatchNotification(): Promise<void> {
    const observed = Promise.withResolvers<Event>()
    window.addEventListener(ORCA_EDITOR_EXTERNAL_FILE_CHANGE_EVENT, observed.resolve, {
      once: true
    })
    await act(async () => {
      watchUpdate()
      const event = (await observed.promise) as CustomEvent
      expect(event.detail.reloadFencedAtWatchReceipt).toBe(true)
    })
  }

  it.each(['file', 'comparison'] as const)(
    'does not supersede Retry after the queued %s refresh starts',
    async (kind) => {
      await act(async () => root.render(<Panel changes={kind === 'comparison'} />))
      await waitForFixtureText(host, 'loaded', original)
      if (kind === 'comparison') {
        await waitForFixtureText(host, 'comparison', original)
      }

      const firstDiffCaptured = Promise.withResolvers<void>()
      const releaseFirstDiff = Promise.withResolvers<void>()
      const firstText = kind === 'file' ? holdNextFixtureRead(disk) : undefined
      if (kind === 'comparison') {
        diff.mockImplementationOnce(async () => {
          const snapshot = await readDiff()
          firstDiffCaptured.resolve()
          await releaseFirstDiff.promise
          return snapshot
        })
      }
      let retry: ReturnType<typeof holdNextFixtureRead> | undefined
      try {
        await deliverCleanWatchNotification()
        await (firstText ? firstText.captured : firstDiffCaptured.promise)
        // The watcher coalescer queues this notice behind the held read for the same tab.
        await deliverCleanWatchNotification()
        expect(tab().isDirty).toBe(false)

        await writeFile(path, newest)
        await act(async () => {
          useAppStore.getState().setEditorDraft(id, draft)
          useAppStore.getState().markFileDirty(id, true)
          watchUpdate()
          root.render(<Panel changes={false} />)
        })
        expect(tab().externalMutation).toBe('changed')
        retry = holdNextFixtureRead(disk)
        await clickFixtureButton(host, 'Reload from Disk')
        await retry.captured

        await act(async () => {
          firstText?.release()
          releaseFirstDiff.resolve()
          // Wait for the settled read's queued continuation, not a timer or another watcher event.
          await new Promise<void>((resolve) => setImmediate(resolve))
        })
        expect(useAppStore.getState().editorDrafts[id]).toBe(draft)
        await act(async () => retry?.release())
        expect(useAppStore.getState().editorDrafts[id]).toBeUndefined()
        expect(tab().isDirty).toBe(false)
        expect(tab().externalMutation).toBeUndefined()
        expect(host.querySelector('[data-testid="loaded"]')?.textContent).toBe(newest)
        expect(await disk()).toBe(newest)
        expect(writes).toBe(0)
      } finally {
        await act(async () => {
          firstText?.release()
          releaseFirstDiff.resolve()
          retry?.release()
        })
      }
    }
  )
})
