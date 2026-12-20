import { getRuntimeFileListTarget, useKeyedExcludeRequest } from './quick-open-file-list-target'
export {
  getRuntimeFileListTarget,
  getNestedWorktreeExcludeRequest
} from './quick-open-file-list-target'
export type {
  NestedWorktreeExcludeRequest,
  RuntimeFileListTarget
} from './quick-open-file-list-target'
import {
  mergeQuickOpenRecentCandidates,
  clearQuickOpenRecentCache,
  useQuickOpenRecentCache
} from './quick-open-recent-validation'
import { useEffect, useMemo, useRef, useState } from 'react'
export { isNestedWorktreePath, getNestedWorktreeExcludePaths } from './quick-open-nested-worktrees'
import { createBrowserUuid } from '@/lib/browser-uuid'
import {
  isQuickOpenRemoteQueryTooLarge,
  QUICK_OPEN_RESULT_LIMIT
} from '@/components/quick-open-search'
import { QUICK_OPEN_LISTING_MAX_RESULTS } from '../../../shared/quick-open-listing-limits'
import {
  cancelRuntimeFileList,
  listRuntimeFiles,
  searchRuntimeFilePaths
} from '@/runtime/runtime-file-search-client'
import { debounceRuntimeFileRequest } from '@/runtime/runtime-file-request-debounce'
import {
  createRuntimeFileListing,
  getCappedLocalSearch,
  getLocalLiteralResolution,
  nextCappedLocalListing,
  type CappedLocalListing,
  type RuntimeFileListing,
  type RuntimeFileListState
} from '@/components/quick-open-capped-local-listing'
import { useAppStore } from '@/store'
import { useFileListWorktree, useWorktreesForRepo } from '@/store/selectors'
import type { FileExplorerOperationOwner } from '@/components/right-sidebar/file-explorer/tree/file-explorer-types'
import {
  getFileExplorerOwnerUnresolvedMessage,
  getFileExplorerOperationRoute,
  useFileListOperationOwner
} from '@/components/right-sidebar/file-explorer/navigation/file-explorer-operation-owner'
import { runtimeTargetForOwnerEnvironment } from '@/runtime/runtime-client-target'

export type { RuntimeFileListState } from '@/components/quick-open-capped-local-listing'

const NO_LISTING: RuntimeFileListing = { requestKey: '', files: [], truncated: false }

export function cleanRuntimeFileListError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']+':\s*Error:\s*/, '')
}

export function useRuntimeFileListForWorktree({
  enabled,
  worktreeId,
  query,
  hostFilterWhenCapped = false,
  localPathQueryWhenCapped,
  recentPaths
}: {
  enabled: boolean
  worktreeId: string | null
  query?: string
  recentPaths?: readonly string[]
  /** When a local listing hits its cap, re-list with `query` applied as the Explorer name filter on the host. */
  hostFilterWhenCapped?: boolean
  /** Use Go to File's fuzzy scan, not the Explorer substring filter, after a local inventory hits its cap. */
  localPathQueryWhenCapped?: string
}): RuntimeFileListState {
  // Why: folder workspaces live in the known-worktree catalog, not worktreesByRepo.
  const worktree = useFileListWorktree(worktreeId)
  const worktreePath = worktree?.path ?? null
  const repoWorktrees = useWorktreesForRepo(worktree?.repoId ?? null)
  const [listing, setListing] = useState(NO_LISTING)
  const [loadingRequest, setLoadingRequest] = useState({ requestKey: '', loading: false })
  const [loadError, setLoadError] = useState<string | null>(null)
  const [cappedLocalListing, setCappedLocalListing] = useState<CappedLocalListing | null>(null)
  const [listedOperationOwner, setListedOperationOwner] = useState<FileExplorerOperationOwner>({
    kind: 'unresolved'
  })

  const target = useMemo(
    () => getRuntimeFileListTarget(worktreeId, worktreePath, repoWorktrees),
    [repoWorktrees, worktreeId, worktreePath]
  )
  const excludeRequest = useKeyedExcludeRequest(target.excludeRequest)

  const operationOwner = useFileListOperationOwner(worktreeId)
  const operationOwnerKey = JSON.stringify(operationOwner)
  const operationOwnerRef = useRef(operationOwner)
  operationOwnerRef.current = operationOwner
  const operationRoute = getFileExplorerOperationRoute(operationOwner)
  const operationRouteAvailable = operationRoute !== null
  const connectionId = operationRoute?.connectionId
  const runtimeEnvironmentId =
    operationOwner.kind === 'runtime' ? operationOwner.environmentId : null
  const activeTargetStatus = useAppStore((state) =>
    connectionId ? state.sshConnectionStates.get(connectionId)?.status : undefined
  )
  const connectionPending =
    activeTargetStatus === 'connecting' ||
    activeTargetStatus === 'deploying-relay' ||
    activeTargetStatus === 'reconnecting'
  const usesRuntimePathSearch =
    (runtimeEnvironmentId !== null || connectionId !== undefined) && query !== undefined
  const remoteQuery = usesRuntimePathSearch ? query.trim() : ''
  const remoteQueryTooLarge = usesRuntimePathSearch && isQuickOpenRemoteQueryTooLarge(remoteQuery)
  const includeIgnored = useAppStore((state) => state.settings?.showGitIgnoredFiles ?? true)
  const followSymlinks = useAppStore((state) => state.settings?.followSymlinkedDirectories ?? false)
  const recentKey = JSON.stringify(recentPaths ?? [])
  const listingKey = JSON.stringify({
    workspace: [worktreeId, worktreePath, operationOwnerKey, excludeRequest.key],
    options: [includeIgnored, followSymlinks, activeTargetStatus]
  })
  const { nameFilter: hostNameFilter, pathQuery: localPathQuery } = getCappedLocalSearch(
    operationOwner.kind === 'local' ? cappedLocalListing : null,
    listingKey,
    localPathQueryWhenCapped ?? query,
    localPathQueryWhenCapped !== undefined ? 'path' : hostFilterWhenCapped ? 'name' : null
  )
  const usesLocalPathSearch = localPathQuery !== ''
  const pathSearchQuery = usesLocalPathSearch ? localPathQuery : remoteQuery
  const eligibilityKey = JSON.stringify([listingKey, recentKey])
  const eligibleRecentCache = useQuickOpenRecentCache(enabled, eligibilityKey)
  const searchMode = usesRuntimePathSearch ? 'remote' : usesLocalPathSearch ? 'local' : 'list'
  const requestKey = JSON.stringify([eligibilityKey, searchMode, pathSearchQuery, hostNameFilter])
  // Hide results immediately on request-key changes, before passive effects start the replacement request.
  const currentListing = listing.requestKey === requestKey ? listing : NO_LISTING
  const startsRequest =
    enabled &&
    target.canList &&
    operationRouteAvailable &&
    !(usesRuntimePathSearch && remoteQueryTooLarge)
  // In the same render/effect gap, report upcoming-request loading instead of a false no-results state.
  const loading = loadingRequest.requestKey === requestKey ? loadingRequest.loading : startsRequest

  useEffect(() => {
    if (!enabled) {
      setCappedLocalListing(null)
      setLoadingRequest({ requestKey, loading: false })
      setListedOperationOwner({ kind: 'unresolved' })
      return
    }

    if (!target.canList || !worktreeId || !worktreePath || !operationRouteAvailable) {
      setListing(NO_LISTING)
      setListedOperationOwner({ kind: 'unresolved' })
      setLoadError(!operationRouteAvailable ? getFileExplorerOwnerUnresolvedMessage() : null)
      setLoadingRequest({ requestKey, loading: false })
      return
    }

    let cancelled = false
    setLoadError(null)

    if (usesRuntimePathSearch && remoteQueryTooLarge) {
      setListing(NO_LISTING)
      setLoadingRequest({ requestKey, loading: false })
      setListedOperationOwner(operationOwnerRef.current)
      return
    }

    setLoadingRequest({ requestKey, loading: true })

    const excludePaths = excludeRequest.paths.length > 0 ? excludeRequest.paths : undefined
    const requestToken = createBrowserUuid()
    const requestAbortController = new AbortController()
    const requestOperationOwner = operationOwnerRef.current
    const requestContext = {
      target: runtimeTargetForOwnerEnvironment(runtimeEnvironmentId),
      worktreeId,
      worktreePath,
      connectionId
    }

    const listFiles = (nameFilter?: string) =>
      listRuntimeFiles(requestContext, {
        includeIgnored,
        ...(includeIgnored === false ? { allowLegacyIncludeIgnored: true } : {}),
        followSymlinks,
        rootPath: worktreePath,
        excludePaths,
        requestToken,
        maxResults: QUICK_OPEN_LISTING_MAX_RESULTS,
        ...(nameFilter ? { nameFilter } : {}),
        signal: requestAbortController.signal
      }).then((files) => ({
        // A full caller-capped page may have more paths; surface possible truncation instead of silently calling it complete (#12547).
        files,
        truncated: files.length >= QUICK_OPEN_LISTING_MAX_RESULTS
      }))
    const request =
      pathSearchQuery.length > 0
        ? debounceRuntimeFileRequest(120, requestAbortController.signal, () =>
            searchRuntimeFilePaths(requestContext, {
              includeIgnored,
              ...(includeIgnored === false ? { allowLegacyIncludeIgnored: true } : {}),
              followSymlinks,
              query: pathSearchQuery,
              limit: usesLocalPathSearch ? QUICK_OPEN_RESULT_LIMIT : 32,
              excludePaths,
              ...(connectionId || usesLocalPathSearch ? { requestToken } : {}),
              signal: requestAbortController.signal
            })
          )
        : hostNameFilter
          ? debounceRuntimeFileRequest(120, requestAbortController.signal, () =>
              listFiles(hostNameFilter)
            )
          : listFiles()

    void request
      .then((result) => {
        if (cancelled) {
          return
        }
        const literal = getLocalLiteralResolution(
          usesLocalPathSearch ? pathSearchQuery : undefined,
          result.files
        )
        const publish = (next: typeof result & { recentError?: string }): void => {
          if (!cancelled) {
            setListing(createRuntimeFileListing(requestKey, next, literal))
            setListedOperationOwner(requestOperationOwner)
          }
        }
        publish(result)
        setLoadingRequest({ requestKey, loading: false })
        if (!usesRuntimePathSearch && !usesLocalPathSearch && !hostNameFilter) {
          setCappedLocalListing((current) =>
            nextCappedLocalListing(current, listingKey, result.truncated)
          )
        }
        if (literal?.matched) {
          return
        }
        return mergeQuickOpenRecentCandidates({
          result,
          completeInventory:
            !result.truncated &&
            !hostNameFilter &&
            !usesLocalPathSearch &&
            (!usesRuntimePathSearch || pathSearchQuery.length === 0),
          candidatePaths: JSON.parse(recentKey),
          cache: eligibleRecentCache,
          key: eligibilityKey,
          context: requestContext,
          options: {
            rootPath: worktreePath,
            includeIgnored,
            ...(includeIgnored === false ? { allowLegacyIncludeIgnored: true } : {}),
            followSymlinks,
            excludePaths
          },
          cancelled: () => cancelled
        }).then((merged) => {
          if (merged) {
            publish(merged)
          }
        })
      })
      .catch((error) => {
        if (!cancelled) {
          setLoadingRequest({ requestKey, loading: false })
        }
        if (!cancelled && hostNameFilter) {
          // Why: a failed host scan falls back to filtering the capped listing, not an error.
          setCappedLocalListing((current) => current && { ...current, hostFilterFailed: true })
        } else if (!cancelled) {
          setListing(NO_LISTING)
          setLoadError(cleanRuntimeFileListError(error))
        }
      })

    return () => {
      cancelled = true
      requestAbortController.abort()
      // Abort host/relay scans on close/workspace switch; abandoned SSH scans would starve filesystem RPCs past their 30s timeout (#7721).
      clearQuickOpenRecentCache(eligibleRecentCache, true)
      cancelRuntimeFileList(requestContext, requestToken)
    }
  }, [
    enabled,
    eligibleRecentCache,
    recentKey,
    eligibilityKey,
    includeIgnored,
    followSymlinks,
    excludeRequest,
    connectionId,
    operationOwnerKey,
    operationRouteAvailable,
    requestKey,
    hostNameFilter,
    listingKey,
    runtimeEnvironmentId,
    target.canList,
    worktreeId,
    worktreePath,
    pathSearchQuery,
    remoteQueryTooLarge,
    usesLocalPathSearch,
    usesRuntimePathSearch
  ])

  return {
    files: currentListing.files,
    loading: loading || connectionPending,
    loadError,
    truncated: currentListing.truncated,
    recentError: currentListing.recentError,
    operationOwner: listedOperationOwner,
    localLiteral: currentListing.localLiteral
  }
}
