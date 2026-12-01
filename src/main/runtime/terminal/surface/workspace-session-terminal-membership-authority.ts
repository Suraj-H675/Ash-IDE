import type { Tab, TabGroup, TabGroupLayoutNode } from '../../../../shared/tab-types'
import { collectTabGroupLayoutGroupIds } from '../../../../shared/workspace-layout/tab-group-moves'
import type {
  TerminalLayoutSnapshot,
  TerminalPaneLayoutNode
} from '../../../../shared/workspace-layout/terminal-tab-types'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { getRepoIdFromWorktreeId } from '../../../../shared/worktree/id'
import { pruneTabGroupLayoutAfterRetirement } from './mobile-session-terminal-retirement'

function collectLeafIds(node: TerminalPaneLayoutNode | null, ids: Set<string>): void {
  if (!node) {
    return
  }
  if (node.type === 'leaf') {
    ids.add(node.leafId)
    return
  }
  collectLeafIds(node.first, ids)
  collectLeafIds(node.second, ids)
}

function layoutHasSameMembership(
  candidate: TerminalLayoutSnapshot,
  current: TerminalLayoutSnapshot
): boolean {
  const candidateIds = new Set<string>()
  const currentIds = new Set<string>()
  collectLeafIds(candidate.root, candidateIds)
  collectLeafIds(current.root, currentIds)
  return (
    candidateIds.size === currentIds.size &&
    [...candidateIds].every((leafId) => currentIds.has(leafId))
  )
}

function rebaseLayout(
  candidate: TerminalLayoutSnapshot | undefined,
  current: TerminalLayoutSnapshot | undefined
): TerminalLayoutSnapshot | undefined {
  if (!current) {
    return undefined
  }
  if (!candidate || !layoutHasSameMembership(candidate, current)) {
    return current
  }
  return {
    ...candidate,
    // Renderer metadata may move; PTY bindings remain host-authoritative.
    ptyIdsByLeafId: current.ptyIdsByLeafId ? { ...current.ptyIdsByLeafId } : undefined
  }
}

function terminalUnifiedTabMatches(tab: Tab, terminalTabIds: ReadonlySet<string>): boolean {
  return (
    tab.contentType === 'terminal' &&
    (terminalTabIds.has(tab.id) || terminalTabIds.has(tab.entityId))
  )
}

function rebaseUnifiedTabs(
  candidate: readonly Tab[],
  current: readonly Tab[],
  terminalTabIds: ReadonlySet<string>
): Tab[] {
  const result = candidate.filter(
    (tab) => tab.contentType !== 'terminal' || terminalUnifiedTabMatches(tab, terminalTabIds)
  )
  const representedTerminalIds = new Set(
    result.flatMap((tab) => (tab.contentType === 'terminal' ? [tab.id, tab.entityId] : []))
  )
  for (const tab of current) {
    if (
      terminalUnifiedTabMatches(tab, terminalTabIds) &&
      !representedTerminalIds.has(tab.id) &&
      !representedTerminalIds.has(tab.entityId)
    ) {
      result.push(tab)
    }
  }
  return result
}

function rebaseTabGroups(
  groups: readonly TabGroup[],
  validTabIds: ReadonlySet<string>
): TabGroup[] {
  return groups.flatMap((group) => {
    const tabOrder = group.tabOrder.filter((tabId) => validTabIds.has(tabId))
    if (tabOrder.length === 0) {
      return []
    }
    const tabIds = new Set(tabOrder)
    const activeTabId =
      group.activeTabId && tabIds.has(group.activeTabId) ? group.activeTabId : (tabOrder[0] ?? null)
    const recentTabIds = group.recentTabIds?.filter((tabId) => tabIds.has(tabId))
    return [
      {
        ...group,
        tabOrder,
        activeTabId,
        // Keep empty explicitly or the group spread restores stale tab ids.
        ...(group.recentTabIds ? { recentTabIds: recentTabIds ?? [] } : {})
      }
    ]
  })
}

/** A stale tab-bar snapshot must not strand a host-restored terminal outside its group. */
function restoreTerminalGroupMembership(
  groups: TabGroup[],
  currentGroups: readonly TabGroup[],
  terminalTabs: readonly Tab[]
): TabGroup[] {
  const listed = new Set(groups.flatMap((group) => group.tabOrder))
  const result = [...groups]
  for (const tab of terminalTabs) {
    if (tab.contentType !== 'terminal' || listed.has(tab.id)) continue
    const canonicalGroup = currentGroups.find(
      (group) => group.id === tab.groupId && group.tabOrder.includes(tab.id)
    )
    if (!canonicalGroup) continue
    const index = result.findIndex((group) => group.id === canonicalGroup.id)
    if (index < 0) {
      result.push({
        ...canonicalGroup,
        activeTabId: tab.id,
        tabOrder: [tab.id],
        recentTabIds: [tab.id]
      })
    } else {
      const group = result[index]!
      result[index] = { ...group, tabOrder: [...group.tabOrder, tab.id] }
    }
    listed.add(tab.id)
  }
  return result
}

/** Preserve the candidate tree; graft only missing groups from the canonical tree. */
function restoreMissingGroupLayout(
  candidate: TabGroupLayoutNode | undefined,
  current: TabGroupLayoutNode | undefined,
  groupIds: ReadonlySet<string>
): TabGroupLayoutNode | undefined {
  const kept = pruneTabGroupLayoutAfterRetirement(candidate, groupIds)
  const present = collectTabGroupLayoutGroupIds(kept)
  const missing = new Set([...groupIds].filter((id) => !present.has(id)))
  const recovered = pruneTabGroupLayoutAfterRetirement(current, missing)
  if (!kept || !recovered) return kept ?? recovered
  return { type: 'split', direction: 'horizontal', first: kept, second: recovered }
}

function rebaseIncarnationBindings(
  session: WorkspaceSessionState,
  prior: WorkspaceSessionState,
  rebasedTabIds: ReadonlySet<string>
): Record<string, string> | undefined {
  const terminalTabIds = new Set(
    Object.values(session.tabsByWorktree).flatMap((tabs) => tabs.map((tab) => tab.id))
  )
  const allowedPaneKeys = new Set<string>()
  for (const tabId of terminalTabIds) {
    const layout = session.terminalLayoutsByTabId[tabId]
    if (!layout) {
      continue
    }
    const leafIds = new Set<string>()
    collectLeafIds(layout.root, leafIds)
    for (const leafId of leafIds) {
      allowedPaneKeys.add(`${tabId}:${leafId}`)
    }
  }
  const merged = { ...session.terminalPtyIncarnationsByPaneKey }
  for (const [paneKey, incarnation] of Object.entries(
    prior.terminalPtyIncarnationsByPaneKey ?? {}
  )) {
    const separator = paneKey.lastIndexOf(':')
    const tabId = paneKey.slice(0, separator)
    const leafId = paneKey.slice(separator + 1)
    if (separator < 1) continue
    const previousPty = prior.terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId?.[leafId]
    if (
      rebasedTabIds.has(tabId) ||
      (!Object.hasOwn(merged, paneKey) &&
        previousPty !== undefined &&
        previousPty === session.terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId?.[leafId])
    ) {
      merged[paneKey] = incarnation
    }
  }
  const retained = Object.fromEntries(
    Object.entries(merged).filter(([paneKey]) => {
      const separator = paneKey.lastIndexOf(':')
      if (separator < 1) {
        return false
      }
      const tabId = paneKey.slice(0, separator)
      if (
        rebasedTabIds.has(tabId) &&
        !Object.hasOwn(prior.terminalPtyIncarnationsByPaneKey ?? {}, paneKey)
      ) {
        return false
      }
      return session.terminalLayoutsByTabId[tabId]
        ? allowedPaneKeys.has(paneKey)
        : terminalTabIds.has(tabId)
    })
  )
  return Object.keys(retained).length > 0 ? retained : undefined
}

export function rebaseWorkspaceSessionTerminalMembership(
  incoming: WorkspaceSessionState,
  prior: WorkspaceSessionState | undefined
): WorkspaceSessionState {
  if (!prior?.terminalTopologyRevisionByRepoId) {
    return incoming
  }
  const terminalTopologyRevisionByRepoId = { ...incoming.terminalTopologyRevisionByRepoId }
  for (const [repoId, revision] of Object.entries(prior.terminalTopologyRevisionByRepoId)) {
    terminalTopologyRevisionByRepoId[repoId] = Math.max(
      revision,
      terminalTopologyRevisionByRepoId[repoId] ?? 0
    )
  }
  const tabsByWorktree = { ...incoming.tabsByWorktree }
  const incomingTerminalLayoutsByTabId = incoming.terminalLayoutsByTabId ?? {}
  const priorTerminalLayoutsByTabId = prior.terminalLayoutsByTabId ?? {}
  const terminalLayoutsByTabId = { ...incomingTerminalLayoutsByTabId }
  const unifiedTabs = { ...incoming.unifiedTabs }
  const tabGroups = { ...incoming.tabGroups }
  const tabGroupLayouts = { ...incoming.tabGroupLayouts }
  const activeTabIdByWorktree = { ...incoming.activeTabIdByWorktree }
  const activeGroupIdByWorktree = { ...incoming.activeGroupIdByWorktree }
  const rebasedTabIds = new Set<string>()
  let includeUnifiedTabs = incoming.unifiedTabs !== undefined
  let includeTabGroups = incoming.tabGroups !== undefined
  let includeTabGroupLayouts = incoming.tabGroupLayouts !== undefined
  let rebasedMembership = false
  const worktreeIds = new Set([
    ...Object.keys(prior.tabsByWorktree),
    ...Object.keys(incoming.tabsByWorktree)
  ])
  for (const worktreeId of worktreeIds) {
    const repoId = getRepoIdFromWorktreeId(worktreeId)
    const revision = terminalTopologyRevisionByRepoId[repoId] ?? 0
    const priorRevision = prior.terminalTopologyRevisionByRepoId[repoId] ?? 0
    const incomingRevision = incoming.terminalTopologyRevisionByRepoId?.[repoId] ?? 0
    if (revision <= 0 || incomingRevision > priorRevision) {
      continue
    }
    rebasedMembership = true
    const currentTabs = prior.tabsByWorktree[worktreeId] ?? []
    const candidateTabsById = new Map(
      (incoming.tabsByWorktree[worktreeId] ?? []).map((tab) => [tab.id, tab])
    )
    const terminalTabIds = new Set(currentTabs.map((tab) => tab.id))
    for (const tabId of terminalTabIds) rebasedTabIds.add(tabId)
    const tabs = currentTabs.map((current) => {
      const candidate = candidateTabsById.get(current.id)
      return candidate ? { ...candidate, ptyId: current.ptyId } : current
    })
    for (const candidate of incoming.tabsByWorktree[worktreeId] ?? []) {
      if (!terminalTabIds.has(candidate.id)) {
        delete terminalLayoutsByTabId[candidate.id]
      }
    }
    for (const tabId of terminalTabIds) {
      const layout = rebaseLayout(
        incomingTerminalLayoutsByTabId[tabId],
        priorTerminalLayoutsByTabId[tabId]
      )
      if (layout) {
        terminalLayoutsByTabId[tabId] = layout
      } else {
        delete terminalLayoutsByTabId[tabId]
      }
    }
    const rebasedUnifiedTabs = rebaseUnifiedTabs(
      incoming.unifiedTabs?.[worktreeId] ?? [],
      prior.unifiedTabs?.[worktreeId] ?? [],
      terminalTabIds
    )
    if (includeUnifiedTabs || rebasedUnifiedTabs.length > 0) {
      unifiedTabs[worktreeId] = rebasedUnifiedTabs
      includeUnifiedTabs = true
    }
    const validTabIds = new Set([...terminalTabIds, ...rebasedUnifiedTabs.map((tab) => tab.id)])
    const priorGroups = prior.tabGroups?.[worktreeId] ?? []
    const rebasedGroups = restoreTerminalGroupMembership(
      rebaseTabGroups(incoming.tabGroups?.[worktreeId] ?? priorGroups, validTabIds),
      priorGroups,
      rebasedUnifiedTabs
    )
    if (includeTabGroups || rebasedGroups.length > 0) {
      tabGroups[worktreeId] = rebasedGroups
      includeTabGroups = true
    }
    const rebasedGroupLayout = restoreMissingGroupLayout(
      incoming.tabGroupLayouts?.[worktreeId] ?? prior.tabGroupLayouts?.[worktreeId],
      prior.tabGroupLayouts?.[worktreeId],
      new Set(rebasedGroups.map((group) => group.id))
    )
    if (rebasedGroupLayout) {
      tabGroupLayouts[worktreeId] = rebasedGroupLayout
      includeTabGroupLayouts = true
    } else {
      delete tabGroupLayouts[worktreeId]
    }
    if (!validTabIds.has(activeTabIdByWorktree[worktreeId] ?? '')) {
      activeTabIdByWorktree[worktreeId] =
        (prior.activeTabIdByWorktree?.[worktreeId] &&
        validTabIds.has(prior.activeTabIdByWorktree[worktreeId] ?? '')
          ? prior.activeTabIdByWorktree[worktreeId]
          : (rebasedGroups[0]?.activeTabId ?? tabs[0]?.id)) ?? null
    }
    // Selection-only renderer saves must not point at a group that no
    // longer exists. Keep valid choices; repair only a missing group target.
    if (
      Object.hasOwn(activeGroupIdByWorktree, worktreeId) &&
      !rebasedGroups.some((group) => group.id === activeGroupIdByWorktree[worktreeId])
    ) {
      const activeTabId = activeTabIdByWorktree[worktreeId]
      const activeUnifiedId = rebasedUnifiedTabs.find(
        (tab) => tab.entityId === activeTabId || tab.id === activeTabId
      )?.id
      const fallback =
        rebasedGroups.find((group) =>
          group.tabOrder.some((id) => id === activeTabId || id === activeUnifiedId)
        ) ??
        rebasedGroups.find((group) => group.id === prior.activeGroupIdByWorktree?.[worktreeId]) ??
        rebasedGroups[0]
      if (fallback) activeGroupIdByWorktree[worktreeId] = fallback.id
      else delete activeGroupIdByWorktree[worktreeId]
    }
    tabsByWorktree[worktreeId] = tabs
  }
  const next: WorkspaceSessionState = {
    ...incoming,
    terminalTopologyRevisionByRepoId,
    ...(rebasedMembership
      ? {
          tabsByWorktree,
          terminalLayoutsByTabId,
          activeTabIdByWorktree,
          ...(incoming.activeGroupIdByWorktree !== undefined ? { activeGroupIdByWorktree } : {}),
          ...(includeUnifiedTabs ? { unifiedTabs } : {}),
          ...(includeTabGroups ? { tabGroups } : {}),
          ...(includeTabGroupLayouts ? { tabGroupLayouts } : {})
        }
      : {})
  }
  return rebasedMembership
    ? {
        ...next,
        terminalPtyIncarnationsByPaneKey: rebaseIncarnationBindings(next, prior, rebasedTabIds)
      }
    : next
}
