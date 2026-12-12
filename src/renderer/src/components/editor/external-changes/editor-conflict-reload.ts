import type { AppState } from '@/store/types'
import { editorBufferIdOfView } from '@/store/slices/editor/buffers/editor-buffer-views'

const pending = new WeakMap<readonly string[], symbol>()

/** Scope a reload to the current shared buffer and only its latest request. */
export function beginEditorConflictReload(
  state: AppState,
  fileId: string
): ((current: AppState) => boolean) | null {
  const recordId = editorBufferIdOfView(state, fileId)
  const views = state.editorBufferViews[recordId]
  if (!views) {
    return null
  }
  const request = Symbol()
  pending.set(views, request)
  return (current) => {
    if (pending.get(views) !== request || current.editorBufferViews[recordId] !== views) {
      return false
    }
    pending.delete(views)
    return true
  }
}

export function cancelEditorConflictReload(state: AppState, fileId: string): void {
  const views = state.editorBufferViews[editorBufferIdOfView(state, fileId)]
  if (views) {
    pending.delete(views)
  }
}
