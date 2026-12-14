// @vitest-environment happy-dom
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { buildEditorSessionData } from '@/lib/workspace-session'
import { buildHydratedEditorSessionState } from '@/store/slices/editor/actions/hydrated-editor-session-state'
import { getDiskBaselineSignature } from '../../../../shared/disk-baseline-signature'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { EditorEditFileSurface } from './EditorEditFileSurface'
import {
  MAX_TEXT_FILE_SIZE,
  readLocalFileContent
} from '../../../../main/ipc/filesystem/filesystem-file-content-inspection'
import { useAppStore } from '@/store'
import { useEditorPanelContentState } from './useEditorPanelContentState'
import { openTestFileInWorkspace } from './ash-external-change-real-file.test-fixture'

vi.mock('./editor-lazy-views', () => ({
  MonacoEditor: () => <div>Built-in text editor</div>,
  CsvViewer: () => <div>Built-in CSV viewer</div>,
  CsvPagedViewer: () => <div>Built-in paged CSV viewer</div>,
  ImageViewer: () => <div>Built-in image viewer</div>,
  IpynbViewer: () => <div>Built-in notebook viewer</div>,
  MermaidViewer: () => <div>Built-in diagram viewer</div>,
  MediaViewer: () => <div>Built-in media viewer</div>
}))
vi.mock('../error-boundaries/RecoverableRenderErrorBoundary', () => ({
  RecoverableRenderErrorBoundary: ({ children }: { children: React.ReactNode }) => children
}))

const file: OpenFile = {
  id: 'local-draft',
  filePath: '/work/project/notes.ts',
  relativePath: 'notes.ts',
  worktreeId: 'local-project',
  mode: 'edit',
  language: 'typescript',
  externalMutation: 'changed',
  isDirty: true
} as OpenFile

const props = {
  activeFile: file,
  viewStateScopeId: file.id,
  editorViewStateKey: file.id,
  diffViewStateKey: file.id,
  pdfViewStateKey: file.id,
  pdfPreferenceKey: file.id,
  fileContent: { content: 'const saved = 1', isBinary: false },
  editBuffer: 'const draft = 2',
  diffContent: undefined,
  activeConflictEntry: null,
  monacoLanguage: 'typescript',
  isMarkdown: false,
  isMermaid: false,
  isSvg: false,
  isCsv: false,
  isNotebook: false,
  mdViewMode: 'source',
  inlineMarkdownRenderState: null,
  isChangesMode: false,
  sideBySide: false,
  showMarkdownTableOfContents: false,
  showMarkdownFrontmatter: false,
  onCloseMarkdownTableOfContents: () => {},
  markdownAnnotationsEnabled: false,
  pendingEditorReveal: null,
  markdownDocuments: {},
  getConflictNavigation: () => undefined,
  getMarkdownSourceLineOffset: () => 0,
  handleContentChange: () => {},
  handleDirtyStateHint: () => {},
  handleSave: async () => true,
  reloadContent: () => {}
} as unknown as ComponentProps<typeof EditorEditFileSurface>

function RestoredPanel(input: typeof props) {
  const openFiles = useAppStore((state) => state.openFiles)
  const drafts = useAppStore((state) => state.editorDrafts)
  const activeFile = openFiles.find((entry) => entry.id === input.activeFile.id) ?? null
  const { fileContents, reloadContent } = useEditorPanelContentState({
    activeFile,
    openFiles,
    isChangesMode: false,
    gitStatusEntries: undefined,
    editorViewMode: {}
  })
  return activeFile ? (
    <EditorEditFileSurface
      {...input}
      activeFile={activeFile}
      fileContent={fileContents[activeFile.id]}
      editBuffer={drafts[activeFile.id]}
      reloadContent={reloadContent}
    />
  ) : null
}

async function renderSurface(
  overrides: Partial<typeof props>,
  useRestoredPanel = false
): Promise<{
  host: HTMLDivElement
  unmount: () => Promise<void>
}> {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const Surface = useRestoredPanel ? RestoredPanel : EditorEditFileSurface
  await act(async () => root.render(<Surface {...props} {...overrides} />))
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount())
      host.remove()
    }
  }
}

afterEach(() => vi.unstubAllGlobals())

function saveFixtureDraft(dir: string, dirty: OpenFile, draft: string) {
  const data = buildEditorSessionData(
    [dirty],
    { [dirty.id]: draft },
    {},
    { [dirty.worktreeId]: dirty.id },
    { [dirty.worktreeId]: 'editor' }
  )
  const storedSession = join(dir, 'session.json')
  writeFileSync(storedSession, JSON.stringify(data))
  return () =>
    buildHydratedEditorSessionState(
      JSON.parse(readFileSync(storedSession, 'utf8')) as WorkspaceSessionState,
      new Set([dirty.worktreeId]),
      dirty.worktreeId
    ).state
}

describe('Ash external file changes always use the built-in recovery warning', () => {
  it('shows the real disk-conflict warning with compare, reload and keep options', async () => {
    const view = await renderSurface({})
    try {
      expect(view.host.querySelector('[role="alert"]')).not.toBeNull()
      expect(view.host.textContent).toContain('This file changed on disk')
      expect(view.host.textContent).toContain('Reload from Disk')
      expect(view.host.textContent).toContain('Compare')
      expect(view.host.textContent).toContain('Keep My Edits')
      expect(view.host.textContent).toContain('Built-in text editor')
    } finally {
      await view.unmount()
    }
  })

  it('does not show a disk-conflict warning on an unmodified file', async () => {
    const view = await renderSurface({
      activeFile: { ...file, externalMutation: undefined, isDirty: false }
    })
    try {
      expect(view.host.querySelector('[role="alert"]')).toBeNull()
      expect(view.host.textContent).toContain('Built-in text editor')
    } finally {
      await view.unmount()
    }
  })

  it.each([
    { leaf: "owner's notes.ts", draft: 'unsaved notes\n<em>literal</em> 🐾' },
    { leaf: 'empty draft.ts', draft: '' },
    { leaf: 'two\nlines.ts', draft: 'newline in filename' }
  ])(
    'recovers the exact stored draft when $leaf disappeared during restart',
    async ({ leaf, draft }) => {
      const dir = mkdtempSync(join(tmpdir(), 'ash-missing-draft-'))
      try {
        const path = join(dir, leaf)
        const initial = 'on disk before exit'
        writeFileSync(path, initial)
        const dirty = {
          ...file,
          id: path,
          filePath: path,
          relativePath: leaf,
          lastKnownDiskSignature: getDiskBaselineSignature(readFileSync(path, 'utf8')),
          externalMutation: undefined
        }
        const restoreDraft = saveFixtureDraft(dir, dirty, draft)
        unlinkSync(path)
        const state = restoreDraft()
        const restored = state.openFiles[0]!
        const failedRead = (() => {
          try {
            readFileSync(path)
          } catch (error) {
            return String(error)
          }
          throw new Error('Fixture file should be absent')
        })()
        const handleSave = vi.fn(async () => true)
        const handleContentChange = vi.fn()
        const reloadContent = vi.fn()
        const view = await renderSurface({
          activeFile: restored,
          fileContent: { content: '', isBinary: false, loadError: failedRead },
          editBuffer: state.editorDrafts[restored.id],
          handleSave,
          handleContentChange,
          reloadContent
        })
        try {
          const text = view.host.querySelector('textarea')
          expect(text).not.toBeNull()
          expect(text!.value).toBe(draft)
          expect(text!.closest('label')?.textContent).toContain('Unsaved draft (select to copy)')
          expect(text!.readOnly).toBe(true)
          expect(text!.disabled).toBe(false)
          expect(view.host.querySelector('button')?.textContent).toContain('Retry')
          expect(handleSave).not.toHaveBeenCalled()
          expect(handleContentChange).not.toHaveBeenCalled()
          expect(reloadContent).not.toHaveBeenCalled()
          expect(existsSync(path)).toBe(false)
        } finally {
          await view.unmount()
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.each(['unsaved notes\n<em>literal</em> 🐾', ''])(
    'recovers a restored text draft when its file was replaced by binary data (%j)',
    async (draft) => {
      const dir = mkdtempSync(join(tmpdir(), 'ash-binary-draft-'))
      try {
        const path = join(dir, 'notes.txt')
        const original = 'saved before close'
        writeFileSync(path, original)
        const restoreDraft = saveFixtureDraft(
          dir,
          {
            ...file,
            id: path,
            filePath: path,
            relativePath: 'notes.txt',
            lastKnownDiskSignature: getDiskBaselineSignature(original),
            externalMutation: undefined
          },
          draft
        )
        const binary = Buffer.from([0, 65, 10])
        writeFileSync(path, binary)
        const state = restoreDraft()
        const fileContent = await readLocalFileContent(path)
        expect(fileContent).toMatchObject({ content: '', isBinary: true })
        const restored = state.openFiles[0]!
        const handleSave = vi.fn(async () => true)
        const handleContentChange = vi.fn()
        const reloadContent = vi.fn()
        const view = await renderSurface({
          activeFile: restored,
          fileContent,
          editBuffer: state.editorDrafts[restored.id],
          handleSave,
          handleContentChange,
          reloadContent
        })
        try {
          const recovery = view.host.querySelector('textarea')
          expect(recovery?.value).toBe(draft)
          expect(recovery?.readOnly).toBe(true)
          expect(recovery?.disabled).toBe(false)
          expect(recovery?.closest('label')?.textContent).toContain(
            'Unsaved draft (select to copy)'
          )
          expect(view.host.textContent).toContain('Binary file')
          expect(handleSave).not.toHaveBeenCalled()
          expect(handleContentChange).not.toHaveBeenCalled()
          expect(reloadContent).not.toHaveBeenCalled()
          await act(async () => view.host.querySelector('button')?.click())
          expect(reloadContent).toHaveBeenCalledExactlyOnceWith(restored, { wakeWslDistro: true })
          expect(handleSave).not.toHaveBeenCalled()
          expect(readFileSync(path)).toEqual(binary)
          expect(state.editorDrafts[restored.id]).toBe(draft)
        } finally {
          await view.unmount()
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.each(['read limit', 'unrelated denial', 'retired read receipt'] as const)(
    'keeps the restored local draft recoverable only for the admitted oversized-file read (%s)',
    async (result) => {
      const dir = mkdtempSync(join(tmpdir(), 'ash-oversize-draft-fixture-'))
      try {
        const path = join(dir, 'notes.txt')
        const initial = 'disk text before restart'
        const draft = 'the exact unsaved draft\n'
        writeFileSync(path, initial)
        openTestFileInWorkspace({ id: path, dir, path, baseline: initial })
        const dirty = {
          ...useAppStore.getState().openFiles[0]!,
          isDirty: true
        }
        const restore = saveFixtureDraft(dir, dirty, draft)
        useAppStore.setState(restore())
        const restored = useAppStore.getState().openFiles[0]!
        // The regular file is logically large but sparse; the native read rejects at fstat.
        const oversized = MAX_TEXT_FILE_SIZE + 4096
        truncateSync(path, oversized)
        const read = vi.fn(async ({ filePath }: { filePath: string }) => {
          expect(filePath).toBe(path)
          try {
            return await readLocalFileContent(filePath)
          } catch (error) {
            const message = String(error)
            throw new Error(
              result !== 'unrelated denial'
                ? `Error invoking remote method 'fs:readFile': ${message}`
                : `EACCES: permission denied, previous failure: ${message}`
            )
          }
        })
        const write = vi.fn()
        vi.stubGlobal('api', { fs: { readFile: read, writeFile: write } })
        const view = await renderSurface({ activeFile: restored }, true)
        try {
          await vi.waitFor(() => expect(view.host.textContent).toContain('File too large:'))
          const copy = view.host.querySelector('textarea')
          if (result !== 'unrelated denial') {
            expect(copy?.value).toBe(draft)
            expect(copy?.readOnly).toBe(true)
            expect(copy?.disabled).toBe(false)
            expect(copy?.closest('label')?.textContent).toContain('Unsaved draft (select to copy)')
            expect(view.host.querySelector('button')?.textContent).toContain('Retry')
          } else {
            expect(copy).toBeNull()
          }
          expect(useAppStore.getState().editorDrafts[restored.id]).toBe(draft)
          expect(read).toHaveBeenCalledTimes(1)
          expect(write).not.toHaveBeenCalled()
          expect(statSync(path).size).toBe(oversized)
          if (result === 'retired read receipt') {
            const replacementDraft = 'draft from the replacement tab'
            await act(async () => {
              useAppStore.getState().closeFile(restored.id, { captureRecentlyClosed: false })
              const replacementId = useAppStore.getState().openFile({
                filePath: path,
                relativePath: 'notes.txt',
                worktreeId: restored.worktreeId,
                mode: 'edit',
                language: 'plaintext'
              })
              expect(replacementId).toBe(restored.id)
              useAppStore.getState().setEditorDraft(replacementId, replacementDraft)
              useAppStore.getState().markFileDirty(replacementId, true)
            })
            expect(useAppStore.getState().editorDrafts[restored.id]).toBe(replacementDraft)
            expect(read).toHaveBeenCalledTimes(1)
            expect(view.host.querySelector('textarea')).toBeNull()

            await act(async () => view.host.querySelector('button')?.click())
            await vi.waitFor(() =>
              expect(view.host.querySelector('textarea')?.value).toBe(replacementDraft)
            )
            expect(read).toHaveBeenCalledTimes(2)
            expect(view.host.querySelector('textarea')?.readOnly).toBe(true)
            expect(write).not.toHaveBeenCalled()
            expect(statSync(path).size).toBe(oversized)
          }
        } finally {
          await view.unmount()
        }
      } finally {
        useAppStore.setState(useAppStore.getInitialState(), true)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.each([
    { activeFile: { ...file, isDirty: false }, editBuffer: props.editBuffer },
    { activeFile: { ...file, readOnly: true }, editBuffer: props.editBuffer },
    { activeFile: file, editBuffer: undefined }
  ])('keeps the binary display for tabs without editable drafts (%#)', async (overrides) => {
    const view = await renderSurface({
      ...overrides,
      fileContent: { content: '', isBinary: true }
    })
    try {
      expect(view.host.textContent).toContain('Binary file — cannot display')
      expect(view.host.querySelector('textarea')).toBeNull()
    } finally {
      await view.unmount()
    }
  })

  it.each([
    [
      'distinct POSIX spelling',
      { ...file, filePath: '/work/caf\u00e9.txt' },
      "ENOENT: no such file or directory, open '/work/cafe\u0301.txt'"
    ],
    [
      'denial quoting another error',
      file,
      `Access denied: ENOENT: no such file or directory, open '${file.filePath}'`
    ],
    [
      'trailing diagnostic',
      file,
      `ENOENT: no such file or directory, open '${file.filePath}'\nNot the requested file`
    ],
    [
      'other IPC method',
      file,
      `Error invoking remote method 'fs:remove': Error: ENOENT: no such file or directory, open '${file.filePath}'`
    ],
    ['unconfirmed permission error', file, 'EACCES: permission denied'],
    ['missing different file', file, "ENOENT: no such file or directory, open '/other'"],
    [
      'no dirty draft',
      { ...file, isDirty: false },
      `ENOENT: no such file or directory, open '${file.filePath}'`
    ],
    [
      'read-only source',
      { ...file, readOnly: true },
      `ENOENT: no such file or directory, open '${file.filePath}'`
    ]
  ] as const)('keeps ordinary errors unchanged: %s', async (_case, activeFile, loadError) => {
    const view = await renderSurface({
      activeFile,
      fileContent: { content: '', isBinary: false, loadError }
    })
    try {
      expect(view.host.querySelector('textarea')).toBeNull()
      expect(view.host.textContent).toContain('Unable to load file')
    } finally {
      await view.unmount()
    }
  })

  it.each([
    ['forbidden', false],
    ['EACCES', false],
    ['ENOENT', true],
    [undefined, true]
  ] as const)(
    'respects structured read error %s before interpreting the wrapped IPC message',
    async (code, expected) => {
      const view = await renderSurface({
        fileContent: {
          content: '',
          isBinary: false,
          loadErrorCode: code,
          loadError: `Error invoking remote method 'fs:readFile': Error: ENOENT: no such file or directory, open '${file.filePath}'`
        }
      })
      try {
        expect(Boolean(view.host.querySelector('textarea'))).toBe(expected)
      } finally {
        await view.unmount()
      }
    }
  )

  it.each([
    ['c:/Work/Draft.ts', true],
    ['C:/work/draft.ts', false]
  ] as const)(
    'recognizes only unambiguous Windows drive spellings: %s',
    async (reported, expected) => {
      const view = await renderSurface({
        activeFile: { ...file, filePath: 'C:\\Work\\Draft.ts' },
        fileContent: {
          content: '',
          isBinary: false,
          loadError: `ENOENT: no such file or directory, open '${reported}'`
        }
      })
      try {
        expect(Boolean(view.host.querySelector('textarea'))).toBe(expected)
      } finally {
        await view.unmount()
      }
    }
  )

  it('no longer delegates warning suppression or file rendering to plugin frame hosts', () => {
    const renderer = 'src/renderer/src/components/editor/'
    for (const path of [
      'PluginBytesCustomEditorSurface.tsx',
      'PluginCustomEditorFrame.tsx',
      'PluginEditorNeedsDesktopNotice.tsx',
      'plugin-custom-editor-frame-events.ts',
      'plugin-custom-editor-host.ts',
      'plugin-custom-editor-outside-merge.ts',
      'use-custom-editor-outside-merge.ts',
      'use-custom-editor-reload-flush.ts',
      'external-changes/CustomEditorExternalChangeBanner.tsx'
    ]) {
      expect(existsSync(resolve(process.cwd(), renderer, path)), path).toBe(false)
    }
    const activeSurface = readFileSync(
      resolve(process.cwd(), renderer, 'EditorEditFileSurface.tsx'),
      'utf8'
    )
    expect(activeSurface).toContain("from './external-changes/ExternalFileChangeBanner'")
    expect(activeSurface).toContain('<ExternalFileChangeBanner')
    expect(activeSurface).not.toMatch(/useCustomEditorMerging|CustomEditorExternalChangeBanner/)
    for (const retained of [
      'save/bytes/editor-bytes-documents.ts',
      'save/bytes/editor-bytes-document-boxes.ts',
      'external-changes/ExternalFileChangeBanner.tsx',
      'save/queue/editor-save-queue.ts'
    ]) {
      expect(existsSync(resolve(process.cwd(), renderer, retained)), retained).toBe(true)
    }
    expect(existsSync(resolve(process.cwd(), renderer, 'plugin-custom-editor-host-types.ts'))).toBe(
      false
    )
    const box = readFileSync(
      resolve(process.cwd(), renderer, 'save/bytes/editor-bytes-document-boxes.ts'),
      'utf8'
    )
    expect(box).toContain('export type CustomEditorBinaryDocument')
  })
})
