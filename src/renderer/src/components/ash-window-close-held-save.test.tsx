// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { createGlobalSettingsFixture } from '../../../shared/global-settings-test-fixture'
import {
  installFixtureFileBridge,
  openTestFileInWorkspace
} from './editor/ash-external-change-real-file.test-fixture'
import { attachEditorAutosaveController } from './editor/autosave/editor-autosave-controller'
import { assessWindowCloseRunningWork } from './terminal/window-close-running-work'
import { useTerminalEditorCloseDialogActions } from './use-terminal-editor-close-dialog-actions'
import { useTerminalEditorCloseFoundation } from './use-terminal-editor-close-foundation'
import { useTerminalEditorCloseQueue } from './use-terminal-editor-close-queue'
import { useTerminalWindowLifecycle } from './use-terminal-window-lifecycle'
import { dispatchWindowCloseRequest } from './window-close-request-coordinator'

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
