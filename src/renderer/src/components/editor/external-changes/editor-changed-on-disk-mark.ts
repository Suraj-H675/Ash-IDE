import type { AppState } from '@/store/types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { canAutoSaveOpenFile } from '../autosave/editor-autosave'
import { editorModelSiblingTabs } from '../save/queue/editor-save-disk-precondition'
import { cancelEditorConflictReload } from './editor-conflict-reload'
import { trackExternalChangeConflictShown } from './editor-external-change-telemetry'

// Share dirty-record/banner/first-surfacing rules across watcher, notification and restore paths; callers retain their echo/eligibility guards.
export function markFileChangedOnDisk(
  state: AppState,
  file: OpenFile,
  options: {
    connectionId: string | undefined
    origin: 'live' | 'restore'
    reloadFencedAtWatchReceipt?: true
  }
): void {
  const tabs = state.openFiles.some((tab) => tab.id === file.id)
    ? editorModelSiblingTabs(state, file)
    : [file]
  if (!tabs.some((tab) => tab.isDirty) || !canAutoSaveOpenFile(file)) {
    return
  }
  // The new disk event can supersede a read even while the same conflict banner is already shown.
  if (options.origin === 'live' && !options.reloadFencedAtWatchReceipt) {
    cancelEditorConflictReload(state, file.id)
  }
  if (file.externalMutation !== 'changed') {
    trackExternalChangeConflictShown(file, options)
  }
  state.setExternalMutation(file.id, 'changed')
}
