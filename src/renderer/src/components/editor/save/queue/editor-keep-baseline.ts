import { editorBufferIdOfView } from '@/store/slices/editor/buffers/editor-buffer-views'
import type { AppState } from '@/store/types'
import type { AppStoreApi } from './editor-save-queue-contract'

type KeepDecision = {
  stamp: symbol
  pending?: Promise<void>
  finish: () => void
  retire: () => void
}

// Keep belongs to the shared buffer. Remember its stamp only for this open record's lifetime.
const decisions = new Map<string, KeepDecision>()

export function editorKeepDecision(state: AppState, viewId: string): symbol | undefined {
  return decisions.get(editorBufferIdOfView(state, viewId))?.stamp
}

export function cancelEditorBaselineRestamp(state: AppState, viewId: string): void {
  decisions.get(editorBufferIdOfView(state, viewId))?.finish()
}

export function trackEditorBaselineRestamp<T>(
  store: AppStoreApi,
  viewId: string,
  read: Promise<T>,
  apply: (result: T, liveViewId: string) => void
): void {
  const recordId = editorBufferIdOfView(store.getState(), viewId)
  decisions.get(recordId)?.retire()
  const { promise, resolve } = Promise.withResolvers<void>()
  const decision: KeepDecision = {
    stamp: Symbol(),
    pending: promise,
    finish() {
      decision.pending = undefined
      resolve()
    },
    retire() {
      if (decisions.get(recordId) === decision) {
        decisions.delete(recordId)
        unsubscribe()
        decision.finish()
      }
    }
  }
  // Closing the last view ends this record's lifetime, even if the same path and tab ID reopen.
  const unsubscribe = store.subscribe((state, previous) => {
    if (
      state.editorBufferViews !== previous.editorBufferViews &&
      !state.editorBufferViews[recordId]
    ) {
      decision.retire()
    }
  })
  decisions.set(recordId, decision)
  void read
    .then((result) => {
      const views = store.getState().editorBufferViews[recordId]
      if (decision.pending && views?.length) {
        apply(result, views.includes(viewId) ? viewId : views[0])
      }
    })
    .then(decision.finish, decision.finish)
}

/** An already queued save follows the current decision, not the lifetime of a superseded disk read. */
export async function waitForModelBaselineRestamps(state: AppState, viewId: string): Promise<void> {
  const recordId = editorBufferIdOfView(state, viewId)
  let pending
  while ((pending = decisions.get(recordId)?.pending)) {
    await pending
  }
}
