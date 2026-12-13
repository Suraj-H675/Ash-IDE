import React, { useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { getConnectionIdForFile } from '@/lib/connection-context'
import { editorTabFileAccess } from '@/lib/local-file-access'
import { readRuntimeFileContent } from '@/runtime/runtime-file-read-client'
import { getRuntimeTargetForFileOwner } from '@/lib/file-owner-runtime-target'
import { useAppStore } from '@/store/index'
import { translate } from '@/i18n/i18n'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { ExternalFileChangeCompareDialog } from './ExternalFileChangeCompareDialog'
import { getDiskBaselineSignature } from '../../../../../shared/disk-baseline-signature'
import { trackExternalChangeConflictAction } from './editor-external-change-telemetry'
import { attemptEditorFileSave } from '../save/commands/editor-file-save-attempt'
import {
  editorModelDraftHolder,
  editorModelSiblingTabs,
  isEditorModelDirty,
  setEditorDiskBaseline
} from '../save/queue/editor-save-disk-precondition'
import {
  cancelEditorBaselineRestamp,
  editorKeepDecision,
  trackEditorBaselineRestamp
} from '../save/queue/editor-keep-baseline'
import { bumpEditorDiscardEpoch, editorDiscardEpoch } from '../save/flush/editor-discard-epoch'
import { editorBufferIdOfView } from '@/store/slices/editor/buffers/editor-buffer-views'
import { setModelExternalMutation } from '../save/queue/editor-save-rebaseline'
import { notifyEditorFileCacheStale } from '../autosave/editor-autosave'
import { hasPendingEditorBufferChange } from '../save/flush/editor-pending-flush'
import type { EditorPanelReloadContent } from '../editor-panel-content-types'
import { isSameEditorFileOperationIdentity } from '@/lib/editor-file-operation-owner'
import { beginEditorConflictReload, cancelEditorConflictReload } from './editor-conflict-reload'

// External writes preserve unsaved drafts and mark a conflict; expose recovery before a later save can overwrite the newer disk content.

const RELOAD_UNDO_TOAST_DURATION_MS = 8_000

function commitTabReload(
  file: OpenFile,
  reloadContent: EditorPanelReloadContent,
  readAlreadyDelivered = false
): void {
  const state = useAppStore.getState()
  const liveTab = state.openFiles.find((openFile) => openFile.id === file.id)
  // A clean tab may share a model whose unsaved draft belongs to a sibling.
  const holder = liveTab ? editorModelDraftHolder(state, liveTab) : undefined
  const discardedDraft = state.editorDrafts[holder?.id ?? file.id]
  const discardedDiskSignature = liveTab?.lastKnownDiskSignature
  // Clear every model sibling’s draft before reload because drafts shadow loaded content.
  const siblings = liveTab ? editorModelSiblingTabs(state, liveTab) : [file]
  // A queued Overwrite must not resurrect the draft this Reload explicitly discards.
  const recordId = editorBufferIdOfView(state, file.id)
  bumpEditorDiscardEpoch(recordId)
  const reloadEpoch = editorDiscardEpoch(recordId)
  cancelEditorBaselineRestamp(state, file.id)
  for (const tab of siblings) {
    state.clearEditorDraft(tab.id)
    state.markFileDirty(tab.id, false)
    state.setExternalMutation(tab.id, null)
    if (!readAlreadyDelivered || tab.id !== file.id) {
      reloadContent(tab)
    }
  }
  if (discardedDraft === undefined) {
    return
  }
  // The Undo belongs to one uninterrupted clean buffer, not a reusable tab ID.
  const toastId = `editor-reload:${recordId}:${reloadEpoch}`
  let available = true
  const retire = (): void => {
    available = false
    unsubscribe()
  }
  const cleanModelTabs = (current: typeof state): OpenFile[] => {
    const tab = current.openFiles.find((candidate) => candidate.id === file.id)
    if (
      !tab ||
      editorBufferIdOfView(current, file.id) !== recordId ||
      editorDiscardEpoch(recordId) !== reloadEpoch
    ) {
      return []
    }
    const tabs = editorModelSiblingTabs(current, tab)
    return tabs.some((candidate) => candidate.isDirty) ? [] : tabs
  }
  const unsubscribe = useAppStore.subscribe((current, previous) => {
    if (current.openFiles !== previous.openFiles && !cleanModelTabs(current).length) {
      retire()
      toast.dismiss(toastId)
    }
  })
  // Diff reloads destroy model undo history; retain recovery in this toast.
  toast(
    translate('auto.components.editor.ExternalFileChangeBanner.5c02de9b31', 'Reloaded from disk'),
    {
      id: toastId,
      onDismiss: retire,
      onAutoClose: retire,
      description: file.relativePath,
      duration: RELOAD_UNDO_TOAST_DURATION_MS,
      action: {
        label: translate('auto.components.editor.ExternalFileChangeBanner.d1e830fa22', 'Undo'),
        onClick: () => {
          const current = useAppStore.getState()
          const modelTabs = available ? cleanModelTabs(current) : []
          retire()
          if (!modelTabs.length) {
            return
          }
          // Tabs that left the model now own independent text and must remain untouched.
          const liveSiblings = modelTabs.filter((tab) =>
            siblings.some((reloaded) => reloaded.id === tab.id)
          )
          if (discardedDiskSignature !== undefined) {
            // Restore the old disk signature so restart scans preserve the conflict alongside the recovered draft.
            setEditorDiskBaseline(current, file.id, discardedDiskSignature)
          }
          for (const tab of liveSiblings) {
            current.setEditorDraft(tab.id, discardedDraft)
            current.markFileDirty(tab.id, true)
            // Restored edits still differ from disk, so restore the conflict and autosave suspension too.
            current.setExternalMutation(tab.id, 'changed')
          }
          trackExternalChangeConflictAction(file, 'undo_reload')
        }
      }
    }
  )
}

function reloadTabContentFromDisk(file: OpenFile, reloadContent: EditorPanelReloadContent): void {
  const writableDiff = file.mode === 'diff' && file.diffSource === 'unstaged' && !file.readOnly
  // Other non-edit conflict surfaces keep their existing reload path.
  if (file.mode !== 'edit' && !writableDiff) {
    commitTabReload(file, reloadContent)
    return
  }
  const state = useAppStore.getState()
  const liveTab = state.openFiles.find((tab) => isSameEditorFileOperationIdentity(file, tab))
  if (!liveTab || liveTab.readOnly) {
    return
  }
  const acceptRequest = beginEditorConflictReload(state, file.id)
  if (!acceptRequest) {
    return
  }
  const recordId = editorBufferIdOfView(state, file.id)
  const discardEpoch = editorDiscardEpoch(recordId)
  const keepDecision = editorKeepDecision(state, file.id)
  const captured = editorModelSiblingTabs(state, liveTab).map((tab) => ({
    tab,
    draft: state.editorDrafts[tab.id]
  }))
  const acceptDiskReplacement = (canPublish: boolean): boolean => {
    const current = useAppStore.getState()
    // A reopened buffer, later choice, or edit made while reading owns its draft.
    if (
      !acceptRequest(current) ||
      editorDiscardEpoch(recordId) !== discardEpoch ||
      editorKeepDecision(current, file.id) !== keepDecision
    ) {
      return false
    }
    if (
      hasPendingEditorBufferChange(current, file.id) ||
      captured.some(({ tab, draft }) => {
        const live = current.openFiles.find((candidate) =>
          isSameEditorFileOperationIdentity(tab, candidate)
        )
        return (
          !live ||
          live.readOnly !== tab.readOnly ||
          (writableDiff &&
            (live.diffSource !== tab.diffSource ||
              live.diffContentReloadNonce !== tab.diffContentReloadNonce)) ||
          live.pendingOwnerMigration === true ||
          live.isDirty !== tab.isDirty ||
          live.lastKnownDiskSignature !== tab.lastKnownDiskSignature ||
          live.externalMutation !== tab.externalMutation ||
          current.editorDrafts[tab.id] !== draft
        )
      })
    ) {
      return false
    }
    if (!canPublish) {
      toast.error(
        translate(
          'editor.fileLoad.conflictReloadFailed',
          'Could not reload from disk. Your edits were kept.'
        )
      )
      return false
    }
    // This is the actual editor read, not a preflight followed by another fallible read.
    commitTabReload(liveTab, reloadContent, true)
    return true
  }
  reloadContent(
    liveTab,
    writableDiff
      ? {
          acceptConflictDiffRead: (result) =>
            acceptDiskReplacement(
              result?.kind === 'text' &&
                // Exact spelling only: a platform alias or same-name file cannot authorize discard.
                result.verifiedWorkingTreeTextPath === liveTab.filePath &&
                result.largeDiffRenderLimit === undefined
            )
        }
      : {
          acceptConflictRead: (result) =>
            acceptDiskReplacement(
              result.loadError === undefined && !result.isBinary && !result.csvPreview
            )
        }
  )
}

function reportKeepComparedDiskChanged(): void {
  toast.error(
    translate(
      'editor.fileLoad.conflictKeepReviewChanged',
      'Could not verify the version shown in Compare. Your edits were kept. Compare again before saving.'
    )
  )
}

export function keepTabEditsOverExternalChange(file: OpenFile, reviewedDiskContent?: string): void {
  const state = useAppStore.getState()
  cancelEditorConflictReload(state, file.id)
  cancelEditorBaselineRestamp(state, file.id)
  const target = getRuntimeTargetForFileOwner(state, file.worktreeId, file.runtimeEnvironmentId)
  if (!target && reviewedDiskContent !== undefined) {
    reportKeepComparedDiskChanged()
    return
  }
  // Clear model-wide so a later watcher mark can invalidate this decision for every sibling.
  setModelExternalMutation(state, file.id, null)
  if (!target) {
    return
  }
  // Track the read so an immediate save compares against the disk the user chose to overwrite.
  const read = readRuntimeFileContent({
    target,
    filePath: file.filePath,
    relativePath: file.relativePath,
    worktreeId: file.worktreeId,
    connectionId: getConnectionIdForFile(file.worktreeId, file.filePath) ?? undefined,
    expectedExternalSshTargetId: file.externalSshTargetId,
    access: editorTabFileAccess(state, file),
    terminalArtifactGrantId: file.terminalArtifactGrantId
  }).catch(() => null)
  trackEditorBaselineRestamp(useAppStore, file.id, read, (result, liveViewId) => {
    const current = useAppStore.getState()
    const liveFile = current.openFiles.find((openFile) => openFile.id === liveViewId)
    // Only stamp if dismissal still stands; newer conflicts and completed saves own the baseline.
    if (!liveFile || liveFile.externalMutation) {
      return
    }
    // Compare showed one concrete version. A later read cannot authorize overwriting unseen bytes.
    const diskContent = result && !result.isBinary ? result.content : undefined
    if (reviewedDiskContent !== undefined && diskContent !== reviewedDiskContent) {
      setModelExternalMutation(current, liveViewId, 'changed')
      reportKeepComparedDiskChanged()
      return
    }
    if (diskContent === undefined) {
      return
    }
    // Move the shared model baseline once for all sibling views.
    const moved = setEditorDiskBaseline(current, liveViewId, getDiskBaselineSignature(diskContent))
    // Dirty siblings share the kept text; revealing them must not reload disk.
    const modelDirty = isEditorModelDirty(current, liveFile)
    for (const tab of moved) {
      current.setExternalMutation(tab.id, null)
      if (!modelDirty && current.editorDrafts[tab.id] === undefined) {
        notifyEditorFileCacheStale(tab.id)
      }
    }
  })
}

/** The banner's Overwrite: the one explicit consent to replace the newer disk content. */
export function overwriteDiskWithTabEdits(file: OpenFile): Promise<boolean> {
  const state = useAppStore.getState()
  cancelEditorConflictReload(state, file.id)
  const live = state.openFiles.find((openFile) => openFile.id === file.id)
  // Find the model’s draft holder, which may be another tab; without one there is nothing to overwrite.
  const holder = live ? editorModelDraftHolder(state, live) : undefined
  return holder
    ? attemptEditorFileSave({ fileId: holder.id, overwrite: true })
    : Promise.resolve(false)
}

type CompareSource = { file: OpenFile; views: readonly string[] }

function isSameCompareSource(
  source: CompareSource,
  file: OpenFile,
  views: readonly string[] | undefined
): boolean {
  return (
    source.views === views &&
    isSameEditorFileOperationIdentity(source.file, file) &&
    source.file.operationProvenance === file.operationProvenance &&
    source.file.terminalArtifactGrantId === file.terminalArtifactGrantId &&
    source.file.readOnly === file.readOnly &&
    !file.pendingOwnerMigration
  )
}

export function ExternalFileChangeBanner({
  file,
  currentContent,
  reloadContent,
  binary = false
}: {
  file: OpenFile
  /** The tab's live buffer (draft if dirty) — what "Keep My Edits" keeps. */
  currentContent: string
  /** Refetch file content for edit tabs or diff content for unstaged tabs. */
  reloadContent: EditorPanelReloadContent
  /** A binary custom editor's tab: its edits can't be compared or kept as text. */
  binary?: boolean
}): React.JSX.Element {
  const [compareSource, setCompareSource] = useState<CompareSource | null>(null)
  const views = useAppStore(
    (state) => state.editorBufferViews[editorBufferIdOfView(state, file.id)]
  )
  const compareOpen = compareSource !== null && isSameCompareSource(compareSource, file, views)
  // The banner can stay mounted across tabs; retire the old comparison before rendering the next.
  if (!compareOpen && compareSource !== null) {
    setCompareSource(null)
  }
  // A sibling of this code model may own its unsaved text.
  const isModelDirty = useAppStore((state) => {
    const live = state.openFiles.find((openFile) => openFile.id === file.id)
    return live ? isEditorModelDirty(state, live) : file.isDirty
  })
  const modelDraft = useAppStore((state) => {
    const live = state.openFiles.find((openFile) => openFile.id === file.id)
    const holder = live ? editorModelDraftHolder(state, live) : undefined
    return holder ? state.editorDrafts[holder.id] : undefined
  })

  const handleReload = (): void => {
    trackExternalChangeConflictAction(file, 'reload')
    reloadTabContentFromDisk(file, reloadContent)
  }
  const handleKeepEdits = (reviewedDiskContent?: string): void => {
    trackExternalChangeConflictAction(file, 'keep')
    keepTabEditsOverExternalChange(file, reviewedDiskContent)
  }
  const handleOverwrite = (): void => {
    void (binary
      ? attemptEditorFileSave({ fileId: file.id, overwrite: true })
      : overwriteDiskWithTabEdits(file))
  }
  const handleCompare = (): void => {
    if (views) {
      trackExternalChangeConflictAction(file, 'compare')
      setCompareSource({ file, views })
    }
  }
  const withCurrentCompare = (action: () => void): void => {
    const state = useAppStore.getState()
    const live = state.openFiles.find((tab) => tab.id === file.id)
    if (
      live?.externalMutation === 'changed' &&
      compareSource &&
      isSameCompareSource(
        compareSource,
        live,
        state.editorBufferViews[editorBufferIdOfView(state, live.id)]
      )
    ) {
      action()
    }
  }

  return (
    // Announce asynchronous external-write conflicts to screen readers.
    <div role="alert" className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-2 text-xs">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <TriangleAlert className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          {/* Wrap the overwrite warning so truncation cannot hide it. */}
          <span className="min-w-0 font-medium text-foreground">
            {translate(
              'auto.components.editor.ExternalFileChangeBanner.7c41e90d12',
              'This file changed on disk while you have unsaved edits. Overwrite replaces the newer disk content.'
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {binary ? null : (
            <Button type="button" size="xs" variant="outline" onClick={handleCompare}>
              {translate('auto.components.editor.ExternalFileChangeBanner.90b2ce7d43', 'Compare')}
            </Button>
          )}
          <Button type="button" size="xs" variant="outline" onClick={handleReload}>
            {translate(
              'auto.components.editor.ExternalFileChangeBanner.3fa2b8d417',
              'Reload from Disk'
            )}
          </Button>
          {/* Only unsaved model edits can overwrite newer disk content. */}
          {(binary ? file.isDirty : isModelDirty) && (
            <Button type="button" size="xs" variant="outline" onClick={handleOverwrite}>
              {translate('auto.components.editor.ExternalFileChangeBanner.overwrite', 'Overwrite')}
            </Button>
          )}
          {binary ? null : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => handleKeepEdits()}
              title={translate(
                'auto.components.editor.ExternalFileChangeBanner.keepHint',
                'Keeps your version. Your next save replaces the version on disk.'
              )}
            >
              {translate(
                'auto.components.editor.ExternalFileChangeBanner.a95d02c644',
                'Keep My Edits'
              )}
            </Button>
          )}
        </div>
      </div>
      {compareOpen && (
        <ExternalFileChangeCompareDialog
          file={file}
          currentContent={modelDraft ?? currentContent}
          open={compareOpen}
          onOpenChange={(open) => {
            if (!open) {
              setCompareSource(null)
            }
          }}
          onReload={() => withCurrentCompare(handleReload)}
          onKeepEdits={(reviewed) => withCurrentCompare(() => handleKeepEdits(reviewed))}
        />
      )}
    </div>
  )
}
