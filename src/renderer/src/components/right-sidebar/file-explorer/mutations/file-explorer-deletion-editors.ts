import type { AppState } from '@/store/types'
import type { OpenFile } from '@/store/slices/editor'
import { editorBufferIdOfView } from '@/store/slices/editor/buffers/editor-buffer-views'
import { editorFileHoldKey } from '@/components/editor/autosave/editor-autosave-holds'
import { hasEditorBytesDraft } from '@/components/editor/save/bytes/editor-bytes-documents'
import {
  flushPendingEditorBuffer,
  hasEditorFrameFlush,
  hasPendingEditorBufferChange
} from '@/components/editor/save/flush/editor-pending-flush'
import { getEditorFileOperationContext } from '@/lib/editor-file-operation-owner'
import type { FileExplorerOperationRoute } from '../navigation/file-explorer-operation-owner'
import { isPathEqualOrDescendant } from '../navigation/file-explorer-paths'
import { runtimeTargetEnvironmentId } from '@/runtime/runtime-client-target'

export type FileExplorerDeletionEditor = Pick<
  OpenFile,
  | 'id'
  | 'filePath'
  | 'worktreeId'
  | 'isDirty'
  | 'runtimeEnvironmentId'
  | 'externalSshTargetId'
  | 'operationProvenance'
>

export function getFileExplorerDeletionEditors(
  state: AppState,
  openFiles: FileExplorerDeletionEditor[],
  deletedPath: string,
  route: FileExplorerOperationRoute
): FileExplorerDeletionEditor[] {
  return openFiles.filter((file) => {
    if (!isPathEqualOrDescendant(file.filePath, deletedPath)) {
      return false
    }
    try {
      const owner = getEditorFileOperationContext(state, file, null)
      // Identical paths on different hosts must not trigger another editor's save or close.
      return (
        runtimeTargetEnvironmentId(owner.target) === runtimeTargetEnvironmentId(route.target) &&
        owner.expectedExecutionHostId === route.expectedExecutionHostId &&
        owner.connectionId === route.connectionId
      )
    } catch {
      // Unverifiable editor ownership cannot authorize a save or close.
      return false
    }
  })
}

/** A successful Delete retires only the unchanged clean views it started with. */
export function settleFileExplorerDeletionEditors(
  getState: () => AppState,
  before: AppState,
  originalEditors: readonly FileExplorerDeletionEditor[],
  deletedPath: string,
  route: FileExplorerOperationRoute,
  closeFile: (fileId: string) => void
): void {
  const originalIds = new Set(originalEditors.map(({ id }) => id))
  const checkCurrent = (state: AppState, fileId: string): boolean => {
    const record = editorBufferIdOfView(before, fileId)
    const originalViews = before.editorBufferViews[record]
    return (
      originalIds.has(fileId) &&
      originalViews !== undefined &&
      editorBufferIdOfView(state, fileId) === record &&
      state.editorBufferViews[record] === originalViews
    )
  }
  const flushFailures = new Set<string>()
  const state = getState()
  const matching = getFileExplorerDeletionEditors(state, state.openFiles, deletedPath, route)
  for (const file of matching) {
    if (!checkCurrent(getState(), file.id)) {
      continue
    }
    // Preserve deferred rich text/CSV input just as the editor Save path does.
    try {
      flushPendingEditorBuffer(getState(), file.id)
    } catch {
      flushFailures.add(file.id)
    }
  }
  const fresh = getState()
  const stillMatching = new Set(
    getFileExplorerDeletionEditors(fresh, fresh.openFiles, deletedPath, route).map(({ id }) => id)
  )
  const candidates = fresh.openFiles.filter((file) => stillMatching.has(file.id))
  const needsPreservation = (file: OpenFile): boolean =>
    file.isDirty ||
    fresh.editorDrafts[file.id] !== undefined ||
    hasPendingEditorBufferChange(fresh, file.id) ||
    hasEditorFrameFlush(fresh, file.id) ||
    hasEditorBytesDraft(file.id) ||
    flushFailures.has(file.id)

  // closeFile can also retire clean views of its same owned document. Do not call it on
  // a sibling if a retained edit or replacement view shares that physical file.
  const preservedPaths = new Set(
    candidates
      .filter((file) => !checkCurrent(fresh, file.id) || needsPreservation(file))
      .map((file) => editorFileHoldKey(fresh, file))
  )
  for (const file of candidates) {
    if (checkCurrent(fresh, file.id) && needsPreservation(file) && !file.externalMutation) {
      fresh.setExternalMutation(file.id, 'deleted')
    }
  }
  for (const file of candidates) {
    if (
      !preservedPaths.has(editorFileHoldKey(fresh, file)) &&
      getState().openFiles.includes(file)
    ) {
      closeFile(file.id)
    }
  }
}
