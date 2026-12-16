import { translate } from '@/i18n/i18n'
import { getConnectionIdForFile } from '@/lib/connection-context'
import type { MarkdownViewMode, OpenFile, PendingEditorReveal } from '@/store/slices/editor'
import type { GitStatusEntry } from '../../../../shared/git/status/git-status-types'
import { ChangesModeView } from './ChangesModeView'
import { ConflictBanner, ConflictPlaceholderView } from './ConflictComponents'
import {
  CsvViewer,
  CsvPagedViewer,
  ImageViewer,
  IpynbViewer,
  MermaidViewer,
  MonacoEditor,
  MediaViewer
} from './editor-lazy-views'
import type { EditorConflictNavigation } from './useEditorConflictNavigation'
import { EditorFileLoadErrorView } from './EditorFileLoadErrorView'
import { RecoverableRenderErrorBoundary } from '../error-boundaries/RecoverableRenderErrorBoundary'
import type {
  DiffContent,
  EditorPanelReloadContent,
  FileContent
} from './editor-panel-content-types'
import { ExternalFileChangeBanner } from './external-changes/ExternalFileChangeBanner'
import type { useMarkdownDocuments } from './markdown/documents/useMarkdownDocuments'
import { EditorMarkdownFileSurface } from './EditorMarkdownFileSurface'
import type { MarkdownRenderState } from './markdown/render-mode/markdown-render-mode'

// Retry is a user act: it may start a stopped WSL distro.
const USER_RETRY = { wakeWslDistro: true }

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/

// Electron drops the Node error fields on local IPC. Only the whole error from
// our file read is evidence; unrelated failures can quote a prior ENOENT.
const MISSING_DRAFT_READ =
  /^(?:Error: )?(?:(?:Error invoking remote method|Error occurred in handler for) 'fs:readFile': (?:Error: )?)?ENOENT: no such file or directory, (?:open|lstat|stat|realpath) '/

function isMissingDraftSource(
  { loadError, loadErrorCode }: FileContent,
  filePath: string
): boolean {
  if (!loadError || !filePath || (loadErrorCode !== undefined && loadErrorCode !== 'ENOENT')) {
    return false
  }
  const prefix = MISSING_DRAFT_READ.exec(loadError)
  if (!prefix || !loadError.endsWith("'")) {
    return false
  }
  // Slice, don't parse a quoted line: POSIX filenames may contain literal
  // quotes, backslashes and newlines, and NFC-equivalent names can coexist.
  const missing = loadError.slice(prefix[0].length, -1)
  if (missing === filePath) {
    return true
  }
  // A drive path permits either separator and drive-letter case. Keep the
  // rest exact (Windows directories can be case-sensitive); don't guess UNC aliases.
  return (
    WINDOWS_DRIVE.test(filePath) &&
    WINDOWS_DRIVE.test(missing) &&
    filePath.charAt(0).toUpperCase() === missing.charAt(0).toUpperCase() &&
    filePath.slice(1).replaceAll('\\', '/') === missing.slice(1).replaceAll('\\', '/')
  )
}

const noopEditorContentChange = (_content: string): void => {}
const noopEditorSave = async (_content: string): Promise<boolean> => false

function binaryFileMessage(): string {
  return translate(
    'auto.components.editor.EditorContent.b9de81ba52',
    'Binary file — cannot display'
  )
}

type MarkdownDocumentsController = ReturnType<typeof useMarkdownDocuments>

export function EditorEditFileSurface({
  activeFile,
  viewStateScopeId,
  editorViewStateKey,
  diffViewStateKey,
  pdfViewStateKey,
  pdfPreferenceKey,
  fileContent,
  diffContent,
  editBuffer,
  activeConflictEntry,
  monacoLanguage,
  isMarkdown,
  isMermaid,
  isSvg = false,
  isCsv,
  isNotebook,
  mdViewMode,
  inlineMarkdownRenderState,
  isChangesMode,
  sideBySide,
  showMarkdownTableOfContents,
  showMarkdownFrontmatter,
  onCloseMarkdownTableOfContents,
  markdownAnnotationsEnabled,
  pendingEditorReveal,
  markdownDocuments,
  getConflictNavigation,
  getMarkdownSourceLineOffset,
  handleContentChange,
  handleDirtyStateHint,
  handleSave,
  reloadContent
}: {
  activeFile: OpenFile
  viewStateScopeId: string
  editorViewStateKey: string
  diffViewStateKey: string
  pdfViewStateKey: string
  pdfPreferenceKey: string
  fileContent: FileContent | undefined
  diffContent: DiffContent | undefined
  editBuffer: string | undefined
  activeConflictEntry: GitStatusEntry | null
  monacoLanguage: string
  isMarkdown: boolean
  isMermaid: boolean
  isSvg?: boolean
  isCsv: boolean
  isNotebook: boolean
  mdViewMode: MarkdownViewMode
  inlineMarkdownRenderState: MarkdownRenderState | null
  isChangesMode: boolean
  sideBySide: boolean
  showMarkdownTableOfContents: boolean
  showMarkdownFrontmatter: boolean
  onCloseMarkdownTableOfContents: () => void
  markdownAnnotationsEnabled: boolean
  pendingEditorReveal: PendingEditorReveal | null
  markdownDocuments: MarkdownDocumentsController
  getConflictNavigation: (
    file: OpenFile,
    content: string,
    viewStateId: string
  ) => EditorConflictNavigation | undefined
  getMarkdownSourceLineOffset: (frontMatterRaw: string) => number
  handleContentChange: (content: string) => void
  handleDirtyStateHint: (dirty: boolean) => void
  handleSave: (content: string) => Promise<boolean>
  reloadContent: EditorPanelReloadContent
}): React.JSX.Element {
  if (activeFile.conflict?.kind === 'conflict-placeholder') {
    return <ConflictPlaceholderView file={activeFile} />
  }
  if (!fileContent) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
        {translate('auto.components.editor.EditorContent.b2735221f5', 'Loading...')}
      </div>
    )
  }
  if (fileContent.csvPreview) {
    return (
      <CsvPagedViewer
        key={activeFile.id}
        file={fileContent.csvPreview}
        preferenceKey={pdfPreferenceKey}
        filePath={activeFile.filePath}
        onReload={() => reloadContent(activeFile)}
      />
    )
  }
  const retainedDraft = activeFile.isDirty && !activeFile.readOnly ? editBuffer : undefined
  // A successful binary read can still make the text editor unavailable. Keep its draft
  // copyable without offering a write, since the current bytes are not a text baseline.
  const recoveringBinaryDraft =
    !fileContent.loadError && fileContent.isBinary && retainedDraft !== undefined
  if (fileContent.loadError || recoveringBinaryDraft) {
    const hasExistingRecovery =
      recoveringBinaryDraft || isMissingDraftSource(fileContent, activeFile.filePath)
    return (
      <EditorFileLoadErrorView
        message={fileContent.loadError ?? binaryFileMessage()}
        code={fileContent.loadErrorCode}
        recoverableDraft={
          hasExistingRecovery || fileContent.canCopyDraftAfterLocalReadSizeLimit
            ? retainedDraft
            : undefined
        }
        canCopyRecoverableDraft={
          hasExistingRecovery ? undefined : fileContent.canCopyDraftAfterLocalReadSizeLimit
        }
        worktreeId={activeFile.worktreeId}
        onRetry={() => reloadContent(activeFile, USER_RETRY)}
        onHostStarted={() => reloadContent(activeFile)}
      />
    )
  }
  if (fileContent.isBinary) {
    if (fileContent.mediaUrl && !fileContent.isImage) {
      return (
        <MediaViewer
          key={fileContent.mediaUrl}
          src={fileContent.mediaUrl}
          mimeType={fileContent.mimeType ?? 'video/mp4'}
          filePath={activeFile.filePath}
          playbackCacheKey={pdfViewStateKey}
          canOpenLocally={
            !activeFile.externalSshTargetId &&
            !activeFile.runtimeEnvironmentId &&
            getConnectionIdForFile(activeFile.worktreeId, activeFile.filePath) === null
          }
        />
      )
    }
    if (fileContent.isImage) {
      return (
        <ImageViewer
          content={fileContent.content}
          src={fileContent.mediaUrl}
          byteSize={fileContent.size}
          filePath={activeFile.filePath}
          mimeType={fileContent.mimeType}
          preferenceKey={pdfPreferenceKey}
          scrollCacheKey={pdfViewStateKey}
        />
      )
    }
    return (
      <div className="flex h-full flex-col">
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          {binaryFileMessage()}
        </div>
      </div>
    )
  }

  const currentContent = editBuffer ?? fileContent.content
  const externalChangeBanner =
    activeFile.externalMutation === 'changed' ? (
      <ExternalFileChangeBanner
        file={activeFile}
        currentContent={currentContent}
        reloadContent={reloadContent}
      />
    ) : null

  if (isChangesMode) {
    const changesView =
      diffContent?.kind === 'error' ? (
        <EditorFileLoadErrorView
          message={diffContent.message}
          recoverableDraft={editBuffer}
          worktreeId={activeFile.worktreeId}
          onRetry={() => reloadContent(activeFile, { ...USER_RETRY, retryDiffLoad: true })}
          onHostStarted={() => reloadContent(activeFile, { retryDiffLoad: true })}
        />
      ) : (
        <ChangesModeView
          activeFile={activeFile}
          dc={diffContent}
          modifiedContent={currentContent}
          activeConflictEntry={activeConflictEntry}
          resolvedLanguage={monacoLanguage}
          sideBySide={sideBySide}
          viewStateScopeId={viewStateScopeId}
          diffViewStateKey={diffViewStateKey}
          onContentChange={handleContentChange}
          onSave={isMarkdown ? markdownDocuments.mdSave : handleSave}
        />
      )
    if (!externalChangeBanner) {
      return changesView
    }
    return (
      <div className="flex flex-1 min-h-0 flex-col">
        {externalChangeBanner}
        <div className="min-h-0 flex-1">{changesView}</div>
      </div>
    )
  }

  // Remount per pane/path so cleanup snapshots scroll instead of reusing an instance across files.
  const monacoRemountKey = `${viewStateScopeId}\u0000${activeFile.filePath}`
  const monacoEditor = (
    // Contain Monaco initialization errors to this pane; retry remounts the editor.
    <RecoverableRenderErrorBoundary
      boundaryId="editor.monaco"
      surface="code-editor"
      resetKey={monacoRemountKey}
    >
      <MonacoEditor
        key={monacoRemountKey}
        fileId={activeFile.id}
        filePath={activeFile.filePath}
        noteSource={activeFile}
        viewStateKey={editorViewStateKey}
        viewStateId={viewStateScopeId}
        relativePath={activeFile.relativePath}
        content={currentContent}
        language={monacoLanguage}
        readOnly={activeFile.readOnly === true}
        liveTail={activeFile.liveTail === true}
        onContentChange={
          activeFile.readOnly === true ? noopEditorContentChange : handleContentChange
        }
        onSave={
          activeFile.readOnly === true
            ? noopEditorSave
            : isMarkdown
              ? markdownDocuments.mdSave
              : handleSave
        }
        worktreeId={activeFile.worktreeId}
        markdownAnnotationsEnabled={markdownAnnotationsEnabled && isMarkdown}
        conflictDecorationsEnabled={activeFile.conflict?.conflictStatus === 'unresolved'}
        revealLine={
          matchesPendingEditorReveal(pendingEditorReveal, activeFile, viewStateScopeId)
            ? pendingEditorReveal.line
            : undefined
        }
        revealColumn={
          matchesPendingEditorReveal(pendingEditorReveal, activeFile, viewStateScopeId)
            ? pendingEditorReveal.column
            : undefined
        }
        revealMatchLength={
          matchesPendingEditorReveal(pendingEditorReveal, activeFile, viewStateScopeId)
            ? pendingEditorReveal.matchLength
            : undefined
        }
        markdownDocuments={isMarkdown ? markdownDocuments.markdownDocuments : undefined}
      />
    </RecoverableRenderErrorBoundary>
  )

  const editorSurface = isMarkdown ? (
    <EditorMarkdownFileSurface
      activeFile={activeFile}
      viewStateScopeId={viewStateScopeId}
      editorViewStateKey={editorViewStateKey}
      currentContent={currentContent}
      mdViewMode={mdViewMode}
      inlineMarkdownRenderState={inlineMarkdownRenderState}
      showMarkdownTableOfContents={showMarkdownTableOfContents}
      showMarkdownFrontmatter={showMarkdownFrontmatter}
      onCloseMarkdownTableOfContents={onCloseMarkdownTableOfContents}
      markdownAnnotationsEnabled={markdownAnnotationsEnabled}
      markdownDocuments={markdownDocuments}
      getMarkdownSourceLineOffset={getMarkdownSourceLineOffset}
      handleContentChange={handleContentChange}
      handleDirtyStateHint={handleDirtyStateHint}
      monacoEditor={monacoEditor}
    />
  ) : isSvg && mdViewMode === 'rich' ? (
    <ImageViewer
      key={activeFile.id}
      svgSource={currentContent}
      filePath={activeFile.filePath}
      mimeType="image/svg+xml"
    />
  ) : isMermaid && mdViewMode === 'rich' ? (
    <MermaidViewer
      key={activeFile.id}
      content={currentContent}
      scrollCacheKey={`${editorViewStateKey}:mermaid-diagram`}
    />
  ) : isCsv && mdViewMode === 'rich' ? (
    <CsvViewer
      key={activeFile.id}
      content={currentContent}
      filePath={activeFile.filePath}
      worktreeId={activeFile.worktreeId}
      runtimeEnvironmentId={activeFile.runtimeEnvironmentId}
      preferenceKey={pdfPreferenceKey}
      fileId={activeFile.id}
      isDirty={activeFile.isDirty}
      onDirtyStateHint={activeFile.readOnly ? undefined : handleDirtyStateHint}
      onContentChange={activeFile.readOnly ? undefined : handleContentChange}
      onSave={activeFile.readOnly ? undefined : handleSave}
    />
  ) : isNotebook && mdViewMode === 'rich' ? (
    <IpynbViewer
      key={activeFile.id}
      content={currentContent}
      fileId={activeFile.id}
      filePath={activeFile.filePath}
      worktreeId={activeFile.worktreeId}
      scrollCacheKey={`${editorViewStateKey}:notebook`}
      onContentChange={handleContentChange}
      onDirtyStateHint={handleDirtyStateHint}
      onSave={handleSave}
    />
  ) : (
    monacoEditor
  )

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      {externalChangeBanner}
      {activeFile.conflict && (
        <ConflictBanner
          file={activeFile}
          entry={activeConflictEntry}
          conflictNavigation={getConflictNavigation(activeFile, currentContent, viewStateScopeId)}
        />
      )}
      <div className="min-h-0 flex-1 relative">{editorSurface}</div>
    </div>
  )
}

function matchesPendingEditorReveal(
  reveal: PendingEditorReveal | null,
  file: Pick<OpenFile, 'id' | 'filePath'>,
  viewStateId: string
): reveal is PendingEditorReveal {
  if (!reveal || (reveal.viewStateId && reveal.viewStateId !== viewStateId)) {
    return false
  }
  return reveal.fileId ? reveal.fileId === file.id : reveal.filePath === file.filePath
}
