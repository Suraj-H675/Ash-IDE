// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppSessionPersistence } from '@/app-shell/use-app-session-persistence'
import type { ShutdownCheckpointStageArgs } from '@/app-shell/shutdown-checkpoint-persist'
import { useAppStore } from '@/store'
import { appApi } from '../../../../preload/api/app-bridge'
import { writeLocalTextFileWithDiskPrecondition } from '../../../../main/ipc/filesystem/local-disk-write-precondition'
import { attemptEditorFileSave } from './save/commands/editor-file-save-attempt'
import { createGlobalSettingsFixture } from '../../../../shared/global-settings-test-fixture'
import { openTestFileInWorkspace } from './ash-external-change-real-file.test-fixture'
import { attachEditorAutosaveController } from './autosave/editor-autosave-controller'
import { CsvGridCell } from './csv/CsvGridCell'
import CsvViewer from './csv/CsvViewer'
import { CSV_MAX_COLUMNS } from './csv/csv-byte-index'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import { CSV_PAGED_PREVIEW_BYTES } from './csv/csv-file-limits'
import { parseCsvTextDocument } from './csv/csv-text-document'
import { useCsvTableEditor } from './csv/useCsvTableEditor'
import { useEditorContentChangeHandler } from './model-lifetime/buffer-text/use-editor-content-change-handler'

const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(channel: string) => Promise<{ ok: true }>>(),
  sendSync: vi.fn<(channel: string, payload: ShutdownCheckpointStageArgs) => { ok: true }>(),
  on: vi.fn()
}))
vi.mock('electron', () => ({ ipcRenderer: ipc }))

const fileId = 'restart-csv'
const disk = 'name,room\nA,101\n'
const first = 'earlier,room\nA,101\n'
const latest = 'latest,room\nA,101\n'
let fixtureRoot: string
let path: string
let detach: () => void

beforeEach(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), 'ash-restart-csv-'))
  path = join(fixtureRoot, 'rooms.csv')
  await writeFile(path, disk)
  openTestFileInWorkspace({ id: fileId, path, dir: fixtureRoot, baseline: disk })
  useAppStore.setState((state) => ({
    openFiles: state.openFiles.map((file) => ({
      ...file,
      relativePath: 'rooms.csv',
      language: 'csv'
    })),
    workspaceSessionReady: true,
    hydrationSucceeded: true,
    settings: createGlobalSettingsFixture({ editorAutoSave: false })
  }))
  ipc.invoke.mockReset().mockResolvedValue({ ok: true })
  ipc.sendSync.mockReset().mockReturnValue({ ok: true })
  vi.stubGlobal('api', {
    app: appApi,
    session: { patch: vi.fn().mockResolvedValue(undefined) },
    ui: { onWindowCloseRequested: () => () => {} }
  })
  detach = attachEditorAutosaveController(useAppStore)
})

afterEach(async () => {
  cleanup()
  detach()
  vi.unstubAllGlobals()
  useAppStore.setState(useAppStore.getInitialState(), true)
  await rm(fixtureRoot, { recursive: true, force: true })
})

function MountedCsv() {
  useAppSessionPersistence()
  const file = useAppStore((state) => state.openFiles[0])
  const draft = useAppStore((state) => state.editorDrafts[fileId])
  const doc = parseCsvTextDocument(draft ?? disk, ',')
  const change = useEditorContentChangeHandler({
    fileContents: { [fileId]: { content: disk, isBinary: false } },
    diffContents: {}
  })
  const editor = useCsvTableEditor({
    document: doc,
    fileId,
    isDirty: file.isDirty,
    onDirtyStateHint: (value) => useAppStore.getState().markFileDirty(fileId, value),
    inspectionRows: null,
    onContentChange: (content) => change(file, content),
    onStructureChange: () => {}
  })
  return (
    <div ref={editor.setRootRef}>
      <CsvGridCell
        header
        id="fixture-name-cell"
        row={0}
        column={0}
        value={doc.rows[0][0]}
        interaction={editor.interaction}
        focusGrid={() => {}}
      />
    </div>
  )
}

function typeCell(header: string, input: string) {
  fireEvent.doubleClick(screen.getByRole('columnheader', { name: header }))
  const cell = screen.getByRole('textbox', { name: 'Edit row 1, column 1' })
  fireEvent.change(cell, { target: { value: input } })
  return cell
}

it.each([false, true])(
  'stages the latest still-focused CSV edit through real app relaunch (older draft: %s)',
  async (hasOlderDraft) => {
    render(<MountedCsv />)
    if (hasOlderDraft) {
      const cell = typeCell('name', 'earlier')
      fireEvent.keyDown(cell, { key: 'Enter' })
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(first)
    }
    const active = typeCell(hasOlderDraft ? 'earlier' : 'name', 'latest')
    expect(active).toHaveProperty('value', 'latest')
    expect(document.activeElement).toBe(active)
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(true)
    expect(useAppStore.getState().editorDrafts[fileId]).toBe(hasOlderDraft ? first : undefined)

    await act(async () => appApi.relaunch())

    expect(ipc.invoke.mock.calls).toEqual([
      ['app:await-before-unload-checkpoint'],
      ['app:relaunch']
    ])
    expect(ipc.sendSync).toHaveBeenCalledTimes(1)
    expect(
      ipc.sendSync.mock.calls[0]?.[1].sessions[0]?.state.openFilesByWorktree?.['wt-1']
    ).toEqual([expect.objectContaining({ filePath: path, dirtyDraftContent: latest })])
    expect(await readFile(path, 'utf8')).toBe(disk)
  }
)

it.each([false, true])(
  'protects CSV input after the restart flush while a save settles (final edit refused: %s)',
  async (refuseFinalEdit) => {
    const reachedWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const write = vi.fn<typeof window.api.fs.writeFile>(
      async ({ filePath, content, diskPrecondition }) => {
        expect(filePath).toBe(path)
        expect(content).toBe(first)
        reachedWrite.resolve()
        await releaseWrite.promise
        return writeLocalTextFileWithDiskPrecondition(filePath, content, diskPrecondition)
      }
    )
    Object.assign(window.api, { fs: { writeFile: write } })
    render(<MountedCsv />)

    let saving: Promise<boolean> | undefined
    let restarting: Promise<string | undefined> | undefined
    try {
      const firstCell = typeCell('name', 'earlier')
      fireEvent.keyDown(firstCell, { key: 'Enter' })
      await act(async () => {
        saving = attemptEditorFileSave({ fileId, fallbackContent: first })
        await reachedWrite.promise
      })
      typeCell('earlier', 'first-restart-flush')
      await act(async () => {
        restarting = appApi.relaunch().then(
          () => undefined,
          (error: Error) => error.message
        )
      })
      const firstFlush = 'first-restart-flush,room\nA,101\n'
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(firstFlush)
      expect(ipc.sendSync).not.toHaveBeenCalled()

      const value = refuseFinalEdit ? 'x'.repeat(CSV_PAGED_PREVIEW_BYTES) : 'latest'
      const pending = typeCell('first-restart-flush', value)
      expect(document.activeElement).toBe(pending)
      expect(pending).toHaveProperty('value', value)
      expect(useAppStore.getState().editorDrafts[fileId]).toBe(firstFlush)
    } finally {
      await act(async () => {
        releaseWrite.resolve()
        await Promise.all([saving, restarting])
      })
    }
    expect(await saving).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
    expect(await readFile(path, 'utf8')).toBe(first)
    if (refuseFinalEdit) {
      expect(await restarting).toBe('Resolve the pending CSV cell edit before saving.')
      expect(ipc.invoke).not.toHaveBeenCalled()
      expect(ipc.sendSync).not.toHaveBeenCalled()
      expect(screen.getByRole('textbox', { name: 'Edit row 1, column 1' })).toHaveProperty(
        'value',
        'x'.repeat(CSV_PAGED_PREVIEW_BYTES)
      )
      expect(useAppStore.getState().editorDrafts[fileId]).toBe('first-restart-flush,room\nA,101\n')
      return
    }
    expect(await restarting).toBeUndefined()
    expect(ipc.invoke.mock.calls).toEqual([
      ['app:await-before-unload-checkpoint'],
      ['app:relaunch']
    ])
    expect(
      ipc.sendSync.mock.calls[0]?.[1].sessions[0]?.state.openFilesByWorktree?.['wt-1']
    ).toEqual([expect.objectContaining({ filePath: path, dirtyDraftContent: latest })])
  }
)

it('allows a clean mounted table that exceeds the preview column limit to restart', async () => {
  const contents = `${Array.from({ length: CSV_MAX_COLUMNS + 1 }, () => 'x').join(',')}\n`
  expect(Buffer.byteLength(contents)).toBeLessThan(CSV_PAGED_PREVIEW_BYTES)
  await writeFile(path, contents)
  useAppStore.getState().setLastKnownDiskSignature(fileId, getDiskBaselineSignature(contents))
  const change = vi.fn()
  function CleanTable() {
    useAppSessionPersistence()
    return (
      <CsvViewer
        content={contents}
        filePath={path}
        fileId={fileId}
        worktreeId="wt-1"
        isDirty={false}
        onContentChange={change}
      />
    )
  }
  render(<CleanTable />)
  expect(screen.getByRole('alert').textContent).toContain(
    'CSV contains too many cells to preview safely.'
  )
  expect(screen.queryByRole('textbox', { name: 'Edit row 1, column 1' })).toBeNull()

  await act(async () => appApi.relaunch())

  expect(ipc.invoke.mock.calls).toEqual([['app:await-before-unload-checkpoint'], ['app:relaunch']])
  expect(ipc.sendSync).toHaveBeenCalledTimes(1)
  expect(change).not.toHaveBeenCalled()
  expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
  expect(useAppStore.getState().editorDrafts[fileId]).toBeUndefined()
  expect(await readFile(path, 'utf8')).toBe(contents)
})
