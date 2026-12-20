import type { FileExplorerOperationOwner } from './right-sidebar/file-explorer/tree/file-explorer-types'
import { splitFileNameFilterTokens } from '../../../shared/file-name-filter-tokens'
import { isQuickOpenQueryTooLarge } from './quick-open-search'
import { parseQuickOpenQueryTarget } from '../../../shared/quick-open-query-target'

/** Last capped local listing; name filters re-list such workspaces on the host. */
export type CappedLocalListing = { key: string; hostFilterFailed: boolean }

export function nextCappedLocalListing(
  current: CappedLocalListing | null,
  key: string,
  truncated: boolean
): CappedLocalListing | null {
  // Why: a failed host filter stays failed so re-listing the same workspace does not retry it.
  return truncated
    ? { key, hostFilterFailed: current?.key === key && current.hostFilterFailed }
    : null
}

/** Keep the Explorer and Go to File search modes distinct; only a capped inventory needs either. */
export function getCappedLocalSearch(
  listing: CappedLocalListing | null,
  key: string,
  query: string | undefined,
  mode: 'name' | 'path' | null
): { nameFilter: string; pathQuery: string } {
  if (listing?.key !== key || !query) {
    return { nameFilter: '', pathQuery: '' }
  }
  return {
    nameFilter:
      mode === 'name' && !listing.hostFilterFailed
        ? splitFileNameFilterTokens(query).join(' ')
        : '',
    pathQuery: mode === 'path' && !isQuickOpenQueryTooLarge(query) ? query.trim() : ''
  }
}

type LocalLiteralResolution = { path: string; matched: boolean }

export type RuntimeFileListState = {
  files: string[]
  loading: boolean
  loadError: string | null
  recentError?: string | null
  truncated?: boolean
  operationOwner?: FileExplorerOperationOwner
  localLiteral?: LocalLiteralResolution
}

type RuntimeFileListingResult = { files: string[]; truncated: boolean; recentError?: string }

export type RuntimeFileListing = RuntimeFileListingResult & {
  requestKey: string
  localLiteral?: LocalLiteralResolution
}

/** Only the fresh local ranked response can settle the raw literal interpretation. */
export function getLocalLiteralResolution(
  candidate: string | undefined,
  rankedFiles: readonly string[]
): LocalLiteralResolution | undefined {
  if (candidate === undefined || parseQuickOpenQueryTarget(candidate).line === undefined) {
    return undefined
  }
  // Main returns exactly this one path iff an eligible raw literal won the same scan.
  return { path: candidate, matched: rankedFiles.length === 1 && rankedFiles[0] === candidate }
}

export function createRuntimeFileListing(
  requestKey: string,
  result: RuntimeFileListingResult,
  localLiteral: LocalLiteralResolution | undefined
): RuntimeFileListing {
  // A cached recent must not reinsert the exact path a fresh ranked scan didn't admit.
  const files =
    localLiteral && !localLiteral.matched
      ? result.files.filter((path) => path !== localLiteral.path)
      : result.files
  return { requestKey, ...result, files, localLiteral }
}
