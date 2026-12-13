import { useCallback, useLayoutEffect, useRef } from 'react'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { DiffContent, FileContent } from '../../editor-panel-content-types'
import { isEditorContentUnchanged } from './editor-content-dirty-state'
import { applyEditorBufferText } from './editor-buffer-adapter'
import { shouldRetainExplicitSaveDraft } from '../../save/queue/editor-explicit-save-draft-hold'
import {
  editorLoadedBaselineSignature,
  type EditorDiskTextSnapshot
} from './editor-loaded-baseline-signature'

function loadedBaselineIsCurrent(
  fileId: string,
  snapshot: EditorDiskTextSnapshot | undefined
): boolean {
  const current = useAppStore.getState().openFiles.find((tab) => tab.id === fileId)
  if (!current) {
    return false
  }
  const known = current.lastKnownDiskSignature
  if (known === undefined) {
    return true
  }
  if (!snapshot) {
    return false
  }
  // Save can settle in the store before React commits the updated content in this pane.
  return editorLoadedBaselineSignature(snapshot) === known
}

/** Commit loaded-content refs in layout effects: stabilize handler identity without letting discarded renders advance dirty baselines. */
export function useEditorContentChangeHandler({
  fileContents,
  diffContents
}: {
  fileContents: Record<string, FileContent>
  diffContents: Record<string, DiffContent>
}): (file: OpenFile | null, content: string) => void {
  const markFileDirty = useAppStore((s) => s.markFileDirty)
  const setEditorDraft = useAppStore((s) => s.setEditorDraft)
  const clearEditorDraft = useAppStore((s) => s.clearEditorDraft)
  const fileContentsRef = useRef(fileContents)
  const diffContentsRef = useRef(diffContents)
  useLayoutEffect(() => {
    fileContentsRef.current = fileContents
    diffContentsRef.current = diffContents
  }, [diffContents, fileContents])

  return useCallback(
    (file: OpenFile | null, content: string) => {
      if (
        !file ||
        !useAppStore.getState().openFiles.some((candidate) => candidate.id === file.id)
      ) {
        return
      }
      setEditorDraft(file.id, content)
      applyEditorBufferText(useAppStore.getState(), file, content)
      const ignoreTrailingWhitespace = file.language === 'markdown'
      if (file.mode === 'edit') {
        const loaded = fileContentsRef.current[file.id]
        const original = loaded?.content ?? ''
        // During an explicit save, the cached baseline may predate the pending write.
        const keepDraft =
          content === original && shouldRetainExplicitSaveDraft(useAppStore.getState, file.id)
        const clean =
          !keepDraft &&
          isEditorContentUnchanged(content, original, ignoreTrailingWhitespace) &&
          loadedBaselineIsCurrent(file.id, loaded)
        markFileDirty(file.id, !clean)
        if (clean && content === original) {
          clearEditorDraft(file.id)
        }
        return
      }
      const diffContent = diffContentsRef.current[file.id]
      const original = diffContent?.kind === 'text' ? diffContent.modifiedContent : ''
      const writableTextDiff =
        file.mode === 'diff' &&
        file.diffSource === 'unstaged' &&
        file.readOnly !== true &&
        diffContent?.kind === 'text'
      const keepDraft =
        writableTextDiff &&
        content === original &&
        shouldRetainExplicitSaveDraft(useAppStore.getState, file.id)
      const clean =
        !keepDraft &&
        isEditorContentUnchanged(content, original, ignoreTrailingWhitespace) &&
        (!writableTextDiff || loadedBaselineIsCurrent(file.id, diffContent))
      markFileDirty(file.id, !clean)
    },
    [clearEditorDraft, markFileDirty, setEditorDraft]
  )
}
