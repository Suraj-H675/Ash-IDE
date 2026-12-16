import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { requireRuntimeTargetForFileOwner } from '@/lib/file-owner-runtime-target'
import { acquireEditorFileOperation } from '@/lib/editor-file-operation-owner'
import type { OpenFile } from '@/store/slices/editor'
import type { GitDiffResult } from '../../../../shared/git/diff/git-diff-compare-types'
import { getConnectionIdForFile } from '@/lib/connection-context'
import { useAppStore } from '@/store'
import {
  getRuntimeGitBranchDiff,
  getRuntimeGitCommitDiff,
  getRuntimeGitDiff
} from '@/runtime/runtime-git-diff-client'
import { getRuntimeGitScope } from '@/runtime/runtime-git-client-context'
import type { DiffContent, InFlightContentRead } from './editor-panel-content-types'
import { canUseChangesModeForFile } from './view-mode/editor-panel-file-mode'
import type { EditorPanelContentLoadOptions } from './external-changes/useEditorPanelExternalContentEvents'
import { stampCleanTabDiskBaseline } from './external-changes/editor-clean-tab-disk-baseline'
import { translate } from '@/i18n/i18n'
import { isWslDistroNotRunningRefusal } from '../../../../shared/wsl-distro-not-running-refusal'

const inFlightDiffReads = new Map<string, InFlightContentRead<GitDiffResult>>()

export type EditorPanelDiffContentLoader = (
  file: OpenFile | null,
  options?: EditorPanelContentLoadOptions
) => Promise<void>

type UseEditorPanelDiffContentLoaderParams = {
  diffReadGenerationCounterRef: MutableRefObject<number>
  diffReadGenerationRef: MutableRefObject<Record<string, number>>
  outstandingDiffReadsRef: MutableRefObject<Record<string, number>>
  setDiffContents: Dispatch<SetStateAction<Record<string, DiffContent>>>
}

function inFlightDiffKey(
  file: OpenFile,
  connectionId: string | undefined,
  compareAgainstHead = false
): string {
  const branch =
    file.diffSource === 'branch' && file.branchCompare
      ? `${file.branchCompare.baseOid ?? ''}..${file.branchCompare.headOid ?? ''}::${file.branchOldPath ?? ''}`
      : ''
  const commit =
    file.diffSource === 'commit' && file.commitCompare
      ? `${file.commitCompare.parentOid ?? 'empty-tree'}..${file.commitCompare.commitOid}::${file.branchOldPath ?? ''}`
      : ''
  return `${connectionId ?? ''}::${file.diffSource ?? ''}::${compareAgainstHead ? 'head' : 'default'}::${file.filePath}::${file.branchOldPath ?? ''}::${branch}::${commit}`
}

export function useEditorPanelDiffContentLoader({
  diffReadGenerationCounterRef,
  diffReadGenerationRef,
  outstandingDiffReadsRef,
  setDiffContents
}: UseEditorPanelDiffContentLoaderParams): EditorPanelDiffContentLoader {
  return useCallback(
    async (file: OpenFile | null, options?: EditorPanelContentLoadOptions): Promise<void> => {
      if (!file || (file.mode === 'edit' && !canUseChangesModeForFile(file))) {
        return
      }
      const generation = diffReadGenerationCounterRef.current + 1
      diffReadGenerationCounterRef.current = generation
      diffReadGenerationRef.current[file.id] = generation
      outstandingDiffReadsRef.current[file.id] = generation
      let acquisition: ReturnType<typeof acquireEditorFileOperation> | undefined
      const requestCurrent = (): boolean => {
        if (diffReadGenerationRef.current[file.id] !== generation) {
          return false
        }
        try {
          acquisition?.assertCurrent()
          return true
        } catch {
          return false
        }
      }
      try {
        if (options?.acceptConflictDiffRead) {
          acquisition = acquireEditorFileOperation(useAppStore.getState, file)
        }
        // Authority can be acquired through a containing folder; only the tab defines its Git path.
        const worktreePath = file.filePath.slice(
          0,
          file.filePath.length - file.relativePath.length - 1
        )
        const branchCompare =
          file.branchCompare?.baseOid && file.branchCompare.headOid && file.branchCompare.mergeBase
            ? file.branchCompare
            : null
        const commitCompare = file.commitCompare?.commitOid ? file.commitCompare : null
        const connectionId = acquisition
          ? acquisition.context.connectionId
          : (getConnectionIdForFile(file.worktreeId, file.filePath) ?? undefined)
        const fileTarget =
          acquisition?.context.target ??
          requireRuntimeTargetForFileOwner(
            useAppStore.getState(),
            file.worktreeId,
            file.runtimeEnvironmentId
          )
        const gitScope = getRuntimeGitScope(fileTarget, connectionId)
        const effectiveDiffSource: typeof file.diffSource =
          file.mode === 'edit' ? 'unstaged' : file.diffSource
        const compareAgainstHead = file.mode === 'edit'
        const wake = options?.wakeWslDistro ? { wakeWslDistro: true } : undefined
        // A background reload must not join (and inherit the refusal of) a wake, or vice versa.
        const key = `${inFlightDiffKey(
          { ...file, diffSource: effectiveDiffSource },
          gitScope ?? undefined,
          compareAgainstHead
        )}${wake ? '::wake' : ''}`
        const registeredRead = inFlightDiffReads.get(key)
        if (
          options?.force &&
          (options.externalEventGeneration === undefined ||
            registeredRead?.externalEventGeneration !== options.externalEventGeneration)
        ) {
          // Forced reloads must bypass deduped reads that predate external changes.
          inFlightDiffReads.delete(key)
        }
        let pending = inFlightDiffReads.get(key)
        if (!pending) {
          const promise: Promise<GitDiffResult> =
            effectiveDiffSource === 'commit'
              ? commitCompare
                ? getRuntimeGitCommitDiff(
                    {
                      target: fileTarget,
                      worktreeId: file.worktreeId,
                      worktreePath,
                      connectionId
                    },
                    {
                      commitOid: commitCompare.commitOid,
                      parentOid: commitCompare.parentOid,
                      filePath: file.relativePath,
                      oldPath: file.branchOldPath
                    },
                    wake
                  )
                : Promise.reject(new Error('Missing commit comparison for diff tab.'))
              : effectiveDiffSource === 'branch' && branchCompare
                ? getRuntimeGitBranchDiff(
                    {
                      target: fileTarget,
                      worktreeId: file.worktreeId,
                      worktreePath,
                      connectionId
                    },
                    {
                      compare: {
                        baseRef: branchCompare.baseRef,
                        baseOid: branchCompare.baseOid!,
                        headOid: branchCompare.headOid!,
                        mergeBase: branchCompare.mergeBase!
                      },
                      filePath: file.relativePath,
                      oldPath: file.branchOldPath
                    },
                    wake
                  )
                : getRuntimeGitDiff(
                    {
                      target: fileTarget,
                      worktreeId: file.worktreeId,
                      worktreePath,
                      connectionId
                    },
                    {
                      filePath: file.relativePath,
                      staged: effectiveDiffSource === 'staged',
                      compareAgainstHead,
                      ...(options?.acceptConflictDiffRead ? { freshWorkingTree: true } : {}),
                      ...(effectiveDiffSource === 'staged' && file.branchOldPath
                        ? { oldPath: file.branchOldPath }
                        : {})
                    },
                    wake
                  )
          pending = { externalEventGeneration: options?.externalEventGeneration, promise }
          inFlightDiffReads.set(key, pending)
          queueMicrotask(() => {
            if (inFlightDiffReads.get(key) === pending) {
              inFlightDiffReads.delete(key)
            }
          })
        }
        const result = await pending.promise
        if (!requestCurrent()) {
          return
        }
        if (options?.acceptConflictDiffRead && !options.acceptConflictDiffRead(result)) {
          return
        }
        if (!requestCurrent()) {
          return
        }
        setDiffContents((prev) => (requestCurrent() ? { ...prev, [file.id]: result } : prev))
        // Why: an unstaged diff saves its modified side to the working-tree file, so that side is its baseline.
        if (
          file.diffSource === 'unstaged' &&
          result.kind === 'text' &&
          result.largeDiffRenderLimit === undefined
        ) {
          stampCleanTabDiskBaseline(file.id, { content: result.modifiedContent, isBinary: false })
        }
      } catch (err) {
        if (!requestCurrent()) {
          return
        }
        if (options?.acceptConflictDiffRead) {
          options.acceptConflictDiffRead(null)
          return
        }
        setDiffContents((prev) => {
          // A poll's reload refused for a stopped WSL distro keeps the diff already shown.
          if (!requestCurrent() || (prev[file.id] && isWslDistroNotRunningRefusal(err))) {
            return prev
          }
          return {
            ...prev,
            [file.id]: {
              // A failed read is never an editable working-tree snapshot.
              kind: 'error',
              message: translate(
                'auto.components.editor.EditorPanel.diffLoadError',
                'Error loading diff: {{error}}',
                {
                  error: String(err)
                }
              )
            }
          }
        })
      } finally {
        if (outstandingDiffReadsRef.current[file.id] === generation) {
          delete outstandingDiffReadsRef.current[file.id]
        }
      }
    },
    [diffReadGenerationCounterRef, diffReadGenerationRef, outstandingDiffReadsRef, setDiffContents]
  )
}
