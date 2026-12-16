import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { OpenFile } from '@/store/slices/editor'
import type { useAppStore } from '@/store'
import type {
  DiffContent,
  EditorPanelReloadContent,
  FileContent
} from './editor-panel-content-types'
import {
  useEditorPanelExternalContentEvents,
  usePruneClosedEditorContent
} from './external-changes/useEditorPanelExternalContentEvents'
import { useEditorPanelFileLoadRetry } from './useEditorPanelFileLoadRetry'
import { useLocalLogTail } from './useLocalLogTail'
import { useEditorPanelFileContentLoader } from './useEditorPanelFileContentLoader'
import { useEditorPanelDiffContentLoader } from './useEditorPanelDiffContentLoader'
import { useEditorPanelActiveTabContentLoad } from './useEditorPanelActiveTabContentLoad'
import { useEditorPanelContentReloadTriggers } from './useEditorPanelContentReloadTriggers'

type GitStatusByWorktree = ReturnType<typeof useAppStore.getState>['gitStatusByWorktree']
type EditorViewModeByFile = ReturnType<typeof useAppStore.getState>['editorViewMode']

type UseEditorPanelContentStateParams = {
  activeFile: OpenFile | null
  isVisible?: boolean
  isChangesMode: boolean
  openFiles: OpenFile[]
  gitStatusEntries: GitStatusByWorktree[string] | undefined
  editorViewMode: EditorViewModeByFile
}

type UseEditorPanelContentStateResult = {
  fileContents: Record<string, FileContent>
  diffContents: Record<string, DiffContent>
  reloadContent: EditorPanelReloadContent
}

export function useEditorPanelContentState({
  activeFile,
  isVisible = true,
  isChangesMode,
  openFiles,
  gitStatusEntries,
  editorViewMode
}: UseEditorPanelContentStateParams): UseEditorPanelContentStateResult {
  const [fileContents, setFileContents] = useState<Record<string, FileContent>>({})
  const [diffContents, setDiffContents] = useState<Record<string, DiffContent>>({})
  const diffContentsRef = useRef(diffContents)
  const fileLoadRetryAttemptsRef = useRef<Record<string, number>>({})
  // Generation fences keep slow superseded reads from overwriting newer content.
  const fileReadGenerationRef = useRef<Record<string, number>>({})
  const diffReadGenerationRef = useRef<Record<string, number>>({})
  const fileReadGenerationCounterRef = useRef(0)
  const diffReadGenerationCounterRef = useRef(0)
  const outstandingFileReadsRef = useRef<Record<string, number>>({})
  const outstandingDiffReadsRef = useRef<Record<string, number>>({})
  const openFilesRef = useRef(openFiles)
  const editorViewModeRef = useRef(editorViewMode)
  const isVisibleRef = useRef(isVisible)
  const selectedConflictReviewFile =
    activeFile?.mode === 'conflict-review' && activeFile.conflictReview?.selectedFileId
      ? (openFiles.find((file) => file.id === activeFile.conflictReview?.selectedFileId) ?? null)
      : null
  const activeContentFileId = selectedConflictReviewFile?.id ?? activeFile?.id ?? null
  const activeContentFileIdRef = useRef(activeContentFileId)

  useLayoutEffect(() => {
    // Why: event-driven readers must only observe state from committed renders.
    diffContentsRef.current = diffContents
    openFilesRef.current = openFiles
    editorViewModeRef.current = editorViewMode
    isVisibleRef.current = isVisible
    activeContentFileIdRef.current = activeContentFileId
  }, [activeContentFileId, diffContents, editorViewMode, isVisible, openFiles])

  useLayoutEffect(() => {
    return () => {
      // Closing the panel need not close its tabs. Retired reads must never restamp the shared store.
      fileReadGenerationRef.current = {}
      diffReadGenerationRef.current = {}
      openFilesRef.current = []
    }
  }, [])

  const invalidateFileContent = useCallback((fileIds: string[]): void => {
    const uniqueIds = new Set(fileIds)
    for (const fileId of uniqueIds) {
      fileReadGenerationRef.current[fileId] = ++fileReadGenerationCounterRef.current
      delete fileLoadRetryAttemptsRef.current[fileId]
    }
    setFileContents((prev) => {
      const next = { ...prev }
      let changed = false
      for (const fileId of uniqueIds) {
        const existing = next[fileId]
        // Keep last-known text until lazy reload lands to avoid Loading flashes on reveal.
        if (existing && existing.isStale !== true) {
          next[fileId] = { ...existing, isStale: true }
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [])

  const invalidateDiffContent = useCallback((fileIds: string[]): void => {
    const uniqueIds = new Set(fileIds)
    for (const fileId of uniqueIds) {
      diffReadGenerationRef.current[fileId] = ++diffReadGenerationCounterRef.current
    }
    setDiffContents((prev) => {
      const next = { ...prev }
      let changed = false
      for (const fileId of uniqueIds) {
        const existing = next[fileId]
        // Keep the last-known diff until lazy reload lands to avoid Loading diff flashes on reveal.
        if (existing && existing.isStale !== true) {
          next[fileId] = { ...existing, isStale: true }
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [])

  const invalidateContent = useCallback(
    (fileIds: string[]): void => {
      invalidateFileContent(fileIds)
      invalidateDiffContent(fileIds)
    },
    [invalidateDiffContent, invalidateFileContent]
  )

  const loadFileContent = useEditorPanelFileContentLoader({
    fileLoadRetryAttemptsRef,
    fileReadGenerationCounterRef,
    fileReadGenerationRef,
    openFilesRef,
    outstandingFileReadsRef,
    setFileContents
  })

  const loadDiffContent = useEditorPanelDiffContentLoader({
    diffReadGenerationCounterRef,
    diffReadGenerationRef,
    outstandingDiffReadsRef,
    setDiffContents
  })

  const reconcilePendingSavedViewReads = useCallback(
    (file: OpenFile, publishesFileText: boolean): void => {
      const { id } = file
      const visible = isVisibleRef.current && activeContentFileIdRef.current === id
      const pendingFile = outstandingFileReadsRef.current[id]
      if (pendingFile !== undefined && fileReadGenerationRef.current[id] === pendingFile) {
        if (publishesFileText) {
          // The save handler supplies the complete text for this view.
          delete fileReadGenerationRef.current[id]
        } else if (visible) {
          void loadFileContent(file.filePath, id, file.worktreeId, file.relativePath, {
            force: true
          })
        } else {
          invalidateFileContent([id])
        }
      }
      const pendingDiff = outstandingDiffReadsRef.current[id]
      if (
        pendingDiff !== undefined &&
        diffReadGenerationRef.current[id] === pendingDiff &&
        (file.mode === 'edit' || (file.mode === 'diff' && file.diffSource === 'unstaged'))
      ) {
        // A save supplies text, not a HEAD comparison. Replace the first visible diff instead of cancelling it.
        if (visible && (file.mode === 'diff' || isChangesMode)) {
          void loadDiffContent(file, { force: true })
        } else {
          invalidateDiffContent([id])
        }
      }
    },
    [invalidateDiffContent, invalidateFileContent, isChangesMode, loadDiffContent, loadFileContent]
  )

  // Route explicit reloads by mode so diff banners refresh diff bodies instead of plain-file caches.
  const reloadContent = useCallback<EditorPanelReloadContent>(
    (file, options): void => {
      if (file.mode === 'diff' || (file.mode === 'edit' && options?.retryDiffLoad)) {
        if (!options?.acceptConflictDiffRead) {
          setDiffContents((prev) => {
            if (!prev[file.id]) {
              return prev
            }
            const next = { ...prev }
            delete next[file.id]
            return next
          })
        }
        void loadDiffContent(file, { force: true, ...options })
        return
      }
      delete fileLoadRetryAttemptsRef.current[file.id]
      if (!options?.acceptConflictRead) {
        setFileContents((prev) => {
          if (!prev[file.id]) {
            return prev
          }
          const next = { ...prev }
          delete next[file.id]
          return next
        })
      }
      void loadFileContent(file.filePath, file.id, file.worktreeId, file.relativePath, {
        force: true,
        ...options
      })
    },
    [loadDiffContent, loadFileContent]
  )

  useLocalLogTail({ openFiles, fileContents, setFileContents, reloadContent })

  useEditorPanelActiveTabContentLoad({
    activeFile,
    selectedConflictReviewFile,
    isVisible,
    isChangesMode,
    gitStatusEntries,
    fileContents,
    diffContents,
    fileReadGenerationRef,
    outstandingFileReadsRef,
    diffReadGenerationRef,
    outstandingDiffReadsRef,
    loadFileContent,
    loadDiffContent
  })

  useEditorPanelFileLoadRetry({
    activeFile: isVisible ? activeFile : null,
    fileContents,
    fileLoadRetryAttemptsRef,
    loadFileContent,
    openFilesRef,
    setFileContents
  })

  useEditorPanelContentReloadTriggers({
    activeFile,
    gitStatusEntries,
    isChangesMode,
    diffContentsRef,
    isVisibleRef,
    openFilesRef,
    invalidateDiffContent,
    invalidateFileContent,
    loadDiffContent,
    loadFileContent
  })

  useEditorPanelExternalContentEvents({
    activeContentFileIdRef,
    invalidateContent,
    invalidateDiffContent,
    isVisibleRef,
    loadDiffContent,
    loadFileContent,
    openFilesRef,
    reconcilePendingSavedViewReads,
    editorViewModeRef,
    setFileContents,
    setDiffContents
  })
  usePruneClosedEditorContent(
    openFiles,
    fileLoadRetryAttemptsRef,
    fileReadGenerationRef,
    diffReadGenerationRef,
    setFileContents,
    setDiffContents
  )

  return { fileContents, diffContents, reloadContent }
}
