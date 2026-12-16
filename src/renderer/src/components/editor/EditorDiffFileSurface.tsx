import { useLayoutEffect, useRef } from 'react'
import { DiffTooLargeNotice } from './diff/large-files/DiffTooLargeNotice'
import { translate } from '@/i18n/i18n'
import type { OpenFile } from '@/store/slices/editor'
import type { DiffContent, EditorPanelReloadContent } from './editor-panel-content-types'
import { getDiffContentSignature } from './diff/sections/diff-content-signature'
import { DiffViewer, ImageDiffViewer, MarkdownPreview } from './editor-lazy-views'
import { ExternalFileChangeBanner } from './external-changes/ExternalFileChangeBanner'
import { EditorFileLoadErrorView } from './EditorFileLoadErrorView'
import { MarkdownPreviewSizeGate } from './markdown-preview/render-tree/MarkdownPreviewSizeGate'
import type { useMarkdownDocuments } from './markdown/documents/useMarkdownDocuments'
import { editorLoadedBaselineSignature } from './model-lifetime/buffer-text/editor-loaded-baseline-signature'

type MarkdownDocumentsController = ReturnType<typeof useMarkdownDocuments>

export function EditorDiffFileSurface({
  activeFile,
  diffContent,
  editBuffer,
  resolvedLanguage,
  sideBySide,
  viewStateScopeId,
  diffViewStateKey,
  mdViewMode,
  isMarkdown,
  showMarkdownTableOfContents,
  onCloseMarkdownTableOfContents,
  markdownAnnotationsEnabled,
  markdownDocuments,
  onContentChange,
  onSave,
  reloadContent
}: {
  activeFile: OpenFile
  diffContent: DiffContent | undefined
  editBuffer: string | undefined
  resolvedLanguage: string
  sideBySide: boolean
  viewStateScopeId: string
  diffViewStateKey: string
  mdViewMode: 'source' | 'preview' | 'rich'
  isMarkdown: boolean
  showMarkdownTableOfContents: boolean
  onCloseMarkdownTableOfContents: () => void
  markdownAnnotationsEnabled: boolean
  markdownDocuments: MarkdownDocumentsController
  onContentChange: (content: string) => void
  onSave: (content: string) => Promise<boolean>
  reloadContent: EditorPanelReloadContent
}): React.JSX.Element {
  const isEditable = activeFile.diffSource === 'unstaged'
  const textDiff = diffContent?.kind === 'text' ? diffContent : undefined
  const diffReloadNonce = activeFile.diffContentReloadNonce ?? 0
  const modifiedModelKey = textDiff
    ? `${diffViewStateKey}:modified:${getDiffContentSignature(textDiff.modifiedContent)}:${diffReloadNonce}`
    : ''
  const modifiedScope = JSON.stringify([viewStateScopeId, activeFile.id, modifiedModelKey])
  const committedModified = useRef<{ scope: string; text: string } | null>(null)
  const showsMarkdownPreview =
    isMarkdown && mdViewMode === 'preview' && textDiff?.largeDiffRenderLimit?.limited !== true
  const tracksWritableModel =
    isEditable && activeFile.readOnly !== true && textDiff !== undefined && !showsMarkdownPreview
  const knownDisk = activeFile.lastKnownDiskSignature
  const staleControlledBaseline =
    tracksWritableModel &&
    editBuffer === undefined &&
    knownDisk !== undefined &&
    editorLoadedBaselineSignature(textDiff) !== knownDisk
  // The wrapper writes changed controlled text into this model and reports it as input.
  // Keep its last committed text while Save has cleared the draft but the disk cache still lags.
  const controlledModified =
    staleControlledBaseline && committedModified.current?.scope === modifiedScope
      ? committedModified.current.text
      : (editBuffer ?? textDiff?.modifiedContent)
  useLayoutEffect(() => {
    committedModified.current =
      tracksWritableModel && controlledModified !== undefined
        ? { scope: modifiedScope, text: controlledModified }
        : null
  }, [controlledModified, modifiedScope, tracksWritableModel])

  if (!diffContent) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
        {translate('auto.components.editor.EditorContent.c88c73a0d3', 'Loading diff...')}
      </div>
    )
  }

  if (diffContent.kind === 'error') {
    return (
      <EditorFileLoadErrorView
        message={diffContent.message}
        recoverableDraft={editBuffer}
        worktreeId={activeFile.worktreeId}
        onRetry={() => reloadContent(activeFile, { wakeWslDistro: true })}
        onHostStarted={() => reloadContent(activeFile)}
      />
    )
  }

  if (diffContent.kind === 'binary') {
    if (diffContent.tooLarge) {
      return <DiffTooLargeNotice />
    }
    if (diffContent.isImage) {
      return (
        <ImageDiffViewer
          originalContent={diffContent.originalContent}
          modifiedContent={diffContent.modifiedContent}
          filePath={activeFile.relativePath}
          mimeType={diffContent.mimeType}
          sideBySide={sideBySide}
        />
      )
    }
    return (
      <div className="flex h-full items-center justify-center px-6 text-center">
        <div className="space-y-2">
          <div className="text-sm font-medium text-foreground">
            {translate('auto.components.editor.EditorContent.78541e254e', 'Binary file changed')}
          </div>
          <div className="text-xs text-muted-foreground">
            {activeFile.diffSource === 'branch'
              ? translate(
                  'auto.components.editor.EditorContent.3c6e71df22',
                  'Text diff is unavailable for this file in branch compare.'
                )
              : translate(
                  'auto.components.editor.EditorContent.8a0898ae4c',
                  'Text diff is unavailable for this file.'
                )}
          </div>
        </div>
      </div>
    )
  }

  const modifiedDiffContent = editBuffer ?? diffContent.modifiedContent
  const largeDiffSaveContentAvailable = !(
    diffContent.largeDiffRenderLimit?.limited === true &&
    editBuffer === undefined &&
    diffContent.modifiedContent.length === 0
  )
  const externalChangeBanner =
    activeFile.externalMutation === 'changed' ? (
      <ExternalFileChangeBanner
        file={activeFile}
        currentContent={modifiedDiffContent}
        reloadContent={reloadContent}
      />
    ) : null

  if (showsMarkdownPreview) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {externalChangeBanner}
        <div className="border-b border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {/* Markdown previews show the modified side because they cannot represent both additions and deletions. */}
          {translate(
            'auto.components.editor.EditorContent.9640d1d3db',
            'Previewing the modified version of this diff. Switch to source mode to inspect changes.'
          )}
        </div>
        <div className="min-h-0 flex-1">
          <MarkdownPreviewSizeGate content={modifiedDiffContent} isDiff>
            <MarkdownPreview
              key={`${viewStateScopeId}:${diffViewStateKey}`}
              content={modifiedDiffContent}
              filePath={activeFile.filePath}
              sourceFileId={activeFile.id}
              sourceWorktreeId={activeFile.worktreeId}
              sourceRelativePath={activeFile.relativePath}
              sourceRuntimeEnvironmentId={activeFile.runtimeEnvironmentId}
              scrollCacheKey={`${diffViewStateKey}:preview`}
              showTableOfContents={showMarkdownTableOfContents}
              onCloseTableOfContents={onCloseMarkdownTableOfContents}
              markdownAnnotationsEnabled={markdownAnnotationsEnabled}
              {...markdownDocuments.previewProps}
            />
          </MarkdownPreviewSizeGate>
        </div>
      </div>
    )
  }

  const originalModelKey = `${diffViewStateKey}:original:${getDiffContentSignature(diffContent.originalContent)}`
  const diffViewer = (
    <DiffViewer
      // Refresh through modifiedModelKey; keying the widget by content would remount and flash on save.
      key={`${viewStateScopeId}:${diffReloadNonce}`}
      modelKey={diffViewStateKey}
      modelOwnerKey={activeFile.id}
      originalModelKey={originalModelKey}
      modifiedModelKey={modifiedModelKey}
      originalContent={diffContent.originalContent}
      modifiedContent={controlledModified ?? modifiedDiffContent}
      largeDiffRenderLimit={diffContent.largeDiffRenderLimit}
      largeDiffSaveContentAvailable={largeDiffSaveContentAvailable}
      language={resolvedLanguage}
      filePath={activeFile.filePath}
      relativePath={activeFile.relativePath}
      sideBySide={sideBySide}
      editable={isEditable}
      worktreeId={activeFile.worktreeId}
      noteSource={activeFile}
      onContentChange={isEditable ? onContentChange : undefined}
      onSave={isEditable ? (isMarkdown ? markdownDocuments.mdSave : onSave) : undefined}
    />
  )
  if (activeFile.externalMutation !== 'changed') {
    return diffViewer
  }
  return (
    // The parent is not flex; h-full prevents zero-height collapse.
    <div className="flex h-full min-h-0 flex-col">
      {externalChangeBanner}
      <div className="flex min-h-0 flex-1 flex-col">{diffViewer}</div>
    </div>
  )
}
