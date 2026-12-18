import { buildDiffEditorFileId } from '@/store/slices/editor/file-ids/editor-file-ids'
import type { WorkspaceSessionSnapshot } from './workspace-session'
import type { LocalUnstagedDiffDraft } from '../../../shared/workspace-session/workspace-session-state-types'

import { exactLocalDiffFilePath, isLocalDiffDraftClient } from './local-diff-draft-checkout'
type DraftRows = Record<string, LocalUnstagedDiffDraft[]>

export function buildLocalUnstagedDiffDrafts(
  snapshot: Pick<
    WorkspaceSessionSnapshot,
    'openFiles' | 'editorDrafts' | 'parkedLocalUnstagedDiffDrafts'
  >
): DraftRows | undefined {
  if (!isLocalDiffDraftClient()) {
    return undefined
  }
  // A missing or different checkout blocks attachment, not retention of that draft's only copy.
  const byWorktree = new Map(
    Object.entries(snapshot.parkedLocalUnstagedDiffDrafts ?? {}).map(([id, rows]) => [
      id,
      [...rows]
    ])
  )
  for (const file of snapshot.openFiles) {
    const draft = snapshot.editorDrafts[file.id]
    if (
      file.mode !== 'diff' ||
      file.diffSource !== 'unstaged' ||
      !file.isDirty ||
      draft === undefined ||
      file.readOnly ||
      file.csvPreviewOnly ||
      file.conflict ||
      file.pendingOwnerMigration ||
      file.externalSshTargetId ||
      file.runtimeEnvironmentId ||
      file.mirroredFromRuntimeSession ||
      file.terminalArtifactGrantId ||
      file.id !== buildDiffEditorFileId(file.worktreeId, 'unstaged', file.relativePath, null) ||
      !file.lastKnownDiskSignature
    ) {
      continue
    }
    const captured = file.operationProvenance?.generation
    if (
      captured &&
      (captured.route.executionHostId !== 'local' || captured.route.runtimeEnvironmentId)
    ) {
      continue
    }
    // An open/recovered view owns the old checkout, regardless of subsequent catalog churn.
    const checkout = file.localDiffDraftCheckout
    if (
      !checkout ||
      checkout.worktreeId !== file.worktreeId ||
      !exactLocalDiffFilePath(checkout.worktreeRoot, file.relativePath, file.filePath)
    ) {
      continue
    }
    const record: LocalUnstagedDiffDraft = {
      repoId: checkout.repoId,
      worktreeRoot: checkout.worktreeRoot,
      worktreeInstanceId: checkout.worktreeInstanceId,
      filePath: file.filePath,
      relativePath: file.relativePath,
      dirtyDraftContent: draft,
      lastKnownDiskSignature: file.lastKnownDiskSignature
    }
    const list = byWorktree.get(file.worktreeId) ?? []
    if (!list.some((row) => sameDraft(row, record))) {
      list.push(record)
    }
    byWorktree.set(file.worktreeId, list)
  }
  return Object.fromEntries(byWorktree)
}

function sameDraft(a: LocalUnstagedDiffDraft, b: LocalUnstagedDiffDraft): boolean {
  return (
    a.repoId === b.repoId &&
    a.worktreeRoot === b.worktreeRoot &&
    a.worktreeInstanceId === b.worktreeInstanceId &&
    a.filePath === b.filePath &&
    a.relativePath === b.relativePath &&
    a.dirtyDraftContent === b.dirtyDraftContent &&
    a.lastKnownDiskSignature === b.lastKnownDiskSignature
  )
}

/** Park a dirty view atomically with an automatic catalog purge; the existing notice is in-memory only. */
export function keepRetiredLocalDiffDrafts<
  T extends Partial<Pick<WorkspaceSessionSnapshot, 'openFiles' | 'parkedLocalUnstagedDiffDrafts'>>
>(
  state: Pick<
    WorkspaceSessionSnapshot,
    'openFiles' | 'editorDrafts' | 'parkedLocalUnstagedDiffDrafts'
  >,
  patch: T
): T {
  if (!patch.openFiles) {
    return patch
  }
  const remaining = new Set(patch.openFiles.map((file) => file.id))
  const retired = state.openFiles.filter(
    (file) => file.localDiffDraftCheckout && file.isDirty && !remaining.has(file.id)
  )
  if (retired.length === 0) {
    return patch
  }
  const kept = buildLocalUnstagedDiffDrafts({ ...state, openFiles: retired })
  return kept && Object.keys(kept).length > 0
    ? { ...patch, parkedLocalUnstagedDiffDrafts: kept }
    : patch
}
