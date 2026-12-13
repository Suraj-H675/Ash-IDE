import {
  editorBufferIdOfView,
  type EditorBufferViewIndex
} from '@/store/slices/editor/buffers/editor-buffer-views'

type ReadEditorBuffers = () => EditorBufferViewIndex

const pending = new WeakMap<ReadEditorBuffers, Map<string, Set<symbol>>>()

/** Keep explicit input matching the cached baseline until this record's close-owned save settles. */
export function retainDraftDuringSaveAndClose(
  getState: ReadEditorBuffers,
  fileId: string
): () => void {
  const recordId = editorBufferIdOfView(getState(), fileId)
  const records = pending.get(getState) ?? new Map<string, Set<symbol>>()
  const holds = records.get(recordId) ?? new Set<symbol>()
  const hold = Symbol()
  holds.add(hold)
  records.set(recordId, holds)
  pending.set(getState, records)
  return () => {
    if (holds.delete(hold) && holds.size === 0) {
      records.delete(recordId)
    }
  }
}

export function shouldRetainSaveAndCloseDraft(
  getState: ReadEditorBuffers,
  fileId: string
): boolean {
  return pending.get(getState)?.has(editorBufferIdOfView(getState(), fileId)) === true
}
