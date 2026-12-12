import { getConnectionIdForFile } from '@/lib/connection-context'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { isEditorModelDirty } from '../save/queue/editor-save-disk-precondition'
import { markFileChangedOnDisk } from './editor-changed-on-disk-mark'
import { hasRecentSelfWrite } from './editor-self-write-registry'

export type FencedReloadNotice = {
  eventGeneration: number
  reloadFencedAtWatchReceipt: true
}

export function resolveQueuedEditorReloadTarget(
  state: AppState,
  panelFile: OpenFile,
  notice: FencedReloadNotice,
  visibleFileId: string | null
): OpenFile | 'stale' | null {
  const file = state.openFiles.find((candidate) => candidate.id === panelFile.id) ?? panelFile
  if (isEditorModelDirty(state, file)) {
    if (file.isDirty && !hasRecentSelfWrite(file.filePath, file.runtimeEnvironmentId)) {
      markFileChangedOnDisk(state, file, {
        connectionId: getConnectionIdForFile(file.worktreeId, file.filePath) ?? undefined,
        origin: 'live',
        reloadFencedAtWatchReceipt: notice.reloadFencedAtWatchReceipt
      })
    }
    // The queued watcher read can now be older than an intentional conflict Reload.
    // Keep the draft, cache, and newer read generation separate from hidden clean views.
    return null
  }
  return file.id === visibleFileId ? file : 'stale'
}
