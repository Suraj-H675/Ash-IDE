import { useAppStore } from '@/store/index'
import {
  editorBufferIdOfView,
  isLastEditorBufferView
} from '@/store/slices/editor/buffers/editor-buffer-views'
import { cancelEditorBaselineRestamp } from '../queue/editor-keep-baseline'
import { retainDraftDuringExplicitSave } from '../queue/editor-explicit-save-draft-hold'
import { bumpEditorDiscardEpoch } from './editor-discard-epoch'
import { requestEditorSaveQuiesce } from '../../autosave/editor-autosave'
import { flushPendingEditorBuffer, hasPendingEditorBufferChange } from './editor-pending-flush'

/** "Don't Save" covers only edits present before waiting for admitted writes. */
export async function discardEditorFileChangesAndClose(fileId: string): Promise<boolean> {
  const before = useAppStore.getState()
  if (!isLastEditorBufferView(before, fileId)) {
    before.closeFile(fileId)
    return true
  }
  // Fence pending edits before flushing so intentional discards stay silent.
  bumpEditorDiscardEpoch(editorBufferIdOfView(before, fileId))
  cancelEditorBaselineRestamp(before, fileId)
  try {
    flushPendingEditorBuffer(useAppStore.getState(), fileId)
  } catch (error) {
    console.warn('Pending edit flush failed before discard', error)
  }
  // Keep the controlled text stable during quiescence. Clearing the draft early would
  // feed old loaded text into writable Diff and can turn that programmatic change into input.
  let changed = false
  let release = (): void => {}
  // An admitted autosave may still replace the old baseline while this discard waits.
  const releaseDraft = retainDraftDuringExplicitSave(useAppStore.getState, fileId)
  const stopWatching = useAppStore.subscribe((state, previous) => {
    changed ||= state.editorDrafts[fileId] !== previous.editorDrafts[fileId]
  })
  try {
    try {
      release = await requestEditorSaveQuiesce({ fileId, discard: true })
    } catch (error) {
      console.warn('Autosave settle failed before discard', error)
    }
    const state = useAppStore.getState()
    if (!state.openFiles.some((file) => file.id === fileId)) {
      return true
    }
    if (changed || hasPendingEditorBufferChange(state, fileId)) {
      return false
    }
    // Leftover drafts make closeFile retain never-saved untitled placeholders on disk.
    state.markFileDirty(fileId, false)
    state.clearEditorDraft(fileId)
    useAppStore.getState().closeFile(fileId)
    return true
  } finally {
    stopWatching()
    releaseDraft()
    release()
  }
}
