import { useCallback, useLayoutEffect, useRef } from 'react'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { DiffContent, FileContent } from '../../editor-panel-content-types'
import { isEditorContentUnchanged } from './editor-content-dirty-state'
import { applyEditorBufferText } from './editor-buffer-adapter'
import { shouldRetainSaveAndCloseDraft } from '../../save/queue/editor-save-close-draft-hold'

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
        const original = fileContentsRef.current[file.id]?.content ?? ''
        // During Save and Close, the cached baseline may predate the pending write.
        const keepDraft =
          content === original && shouldRetainSaveAndCloseDraft(useAppStore.getState, file.id)
        markFileDirty(
          file.id,
          keepDraft || !isEditorContentUnchanged(content, original, ignoreTrailingWhitespace)
        )
        if (content === original && !keepDraft) {
          clearEditorDraft(file.id)
        }
        return
      }
      const diffContent = diffContentsRef.current[file.id]
      const original = diffContent?.kind === 'text' ? diffContent.modifiedContent : ''
      const keepDraft =
        file.mode === 'diff' &&
        file.diffSource === 'unstaged' &&
        file.readOnly !== true &&
        diffContent?.kind === 'text' &&
        content === original &&
        shouldRetainSaveAndCloseDraft(useAppStore.getState, file.id)
      markFileDirty(
        file.id,
        keepDraft || !isEditorContentUnchanged(content, original, ignoreTrailingWhitespace)
      )
    },
    [clearEditorDraft, markFileDirty, setEditorDraft]
  )
}
