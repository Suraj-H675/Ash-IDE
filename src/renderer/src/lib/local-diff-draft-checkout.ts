import type { AppState } from '@/store/types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  selectDetectedWorktreesByRepo,
  selectWorktreesByRepo
} from '@/store/workspace-record-selectors'
import { joinPath } from './path'
import { isPairedWebClientWindow } from './desktop-window-chrome'
import { getRendererAppPlatform } from './renderer-app-platform'
import { isRepoOnCatalogHost } from '../../../shared/execution-host'
import { ORCA_LAYOUT_OWNER_IS_MAIN } from '../../../shared/layout-owner-switch'

export type LocalDiffCheckoutCatalog = Pick<AppState, 'repos' | 'worktreesByRepo'> &
  Partial<Pick<AppState, 'detectedWorktreesByRepo'>>
export type LocalDiffDraftCheckout = Readonly<{
  worktreeId: string
  repoId: string
  worktreeRoot: string
  worktreeInstanceId: string
}>

type DiffPath = Pick<OpenFile, 'worktreeId' | 'filePath' | 'relativePath'>

export function isLocalDiffDraftClient(): boolean {
  // The normal desktop owns these tabs. Main-owned frames have no private Diff view bridge.
  return (
    !ORCA_LAYOUT_OWNER_IS_MAIN && getRendererAppPlatform() === 'linux' && !isPairedWebClientWindow()
  )
}

// Git's ordinary source-control path is relative to the catalog checkout. No folder workspace,
// runtime proxy, SSH route, missing catalog row or same-ID twin can lend local ownership.
function localCheckout(catalog: LocalDiffCheckoutCatalog, id: string) {
  if (!isLocalDiffDraftClient()) {
    return undefined
  }
  const rows = Object.values(selectWorktreesByRepo(catalog))
    .flat()
    .filter((row) => row.id === id)
  const row = rows.length === 1 ? rows[0] : undefined
  if (
    !row ||
    row.isBare ||
    row.prunable ||
    (row.hostId && row.hostId !== 'local') ||
    row.runtimeOwnerEnvironmentId ||
    !row.path.startsWith('/') ||
    !row.instanceId ||
    (row.identity &&
      (row.identity.instanceId !== row.instanceId || row.identity.executionHostId !== 'local'))
  ) {
    return undefined
  }
  const repos = catalog.repos.filter((repo) => repo.id === row.repoId)
  if (repos.length !== 1 || repos[0].kind === 'folder' || !isRepoOnCatalogHost(repos[0])) {
    return undefined
  }
  const detected = selectDetectedWorktreesByRepo(catalog)?.[row.repoId]
  if (detected) {
    // A failed/delayed scan may intentionally leave the old visible row in place. That
    // supports display, but does not renew attachment/write authority for this draft.
    const detectedRows = detected.worktrees.filter((candidate) => candidate.id === id)
    if (
      !detected.authoritative ||
      detectedRows.length !== 1 ||
      detectedRows[0].instanceId !== row.instanceId ||
      detectedRows[0].path !== row.path ||
      detectedRows[0].repoId !== row.repoId ||
      (detectedRows[0].hostId && detectedRows[0].hostId !== 'local') ||
      detectedRows[0].runtimeOwnerEnvironmentId
    ) {
      return undefined
    }
  }
  return {
    worktreeId: id,
    repoId: row.repoId,
    worktreeRoot: row.path,
    worktreeInstanceId: row.instanceId
  }
}

export function exactLocalDiffFilePath(
  root: string,
  relativePath: string,
  filePath: string
): boolean {
  return (
    !relativePath.includes('\0') &&
    !relativePath.split('/').some((part) => part === '' || part === '.' || part === '..') &&
    joinPath(root, relativePath) === filePath
  )
}

export function captureLocalDiffDraftCheckout(
  catalog: LocalDiffCheckoutCatalog,
  file: DiffPath
): LocalDiffDraftCheckout | undefined {
  const checkout = localCheckout(catalog, file.worktreeId)
  return checkout && exactLocalDiffFilePath(checkout.worktreeRoot, file.relativePath, file.filePath)
    ? checkout
    : undefined
}
