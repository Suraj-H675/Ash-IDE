import { expect, it, vi } from 'vitest'
import { fixture } from './profile-state-delayed-authority-fixture'
import {
  makeSessionWithTerminalBuffers,
  TEST_LEAF_1,
  TEST_LEAF_2
} from '../persistence-session-fixtures'
import { rebaseWorkspaceSessionTerminalMembership } from '../../runtime/terminal/surface/workspace-session-terminal-membership-authority'
import { collectTabGroupLayoutGroupIds } from '../../../shared/workspace-layout/tab-group-moves'

vi.mock('../../telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../telemetry/cohort-classifier', () => ({
  getCohortAtEmit: () => ({ nth_repo_added: 2 })
}))
vi.mock('../../ssh/config/ssh-config-parser', () => ({
  loadUserSshConfig: () => ({ hosts: [] }),
  sshConfigHostsToTargets: () => []
}))

const worktree = 'repo-local::/fixture/local'
const tabId = 'workbench-new-tab'

it('preserves admitted terminal membership through stale full and group-only saves, including disk persistence', async () => {
  const { store, readState } = await fixture()
  // Start with a repo whose membership authority has already been established.
  store.setWorkspaceSession({
    ...store.getWorkspaceSession(),
    terminalTopologyRevisionByRepoId: { 'repo-local': 1 }
  })
  const stale = structuredClone(store.getWorkspaceSession())
  expect(
    await store.admitTerminalPane({
      type: 'createTerminalTab',
      workspace: worktree,
      tabId,
      leafId: TEST_LEAF_1
    })
  ).toBe('admitted')
  const admitted = structuredClone(store.getWorkspaceSession())
  const canonicalRow = admitted.unifiedTabs?.[worktree]?.find((row) => row.entityId === tabId)
  expect(canonicalRow).toBeDefined()
  const groupId = canonicalRow!.groupId
  const bogus = structuredClone(admitted)
  bogus.terminalLayoutsByTabId[tabId]!.ptyIdsByLeafId = { [TEST_LEAF_1]: 'retired-pty' }
  store.setWorkspaceSession(bogus)
  expect(
    store.getWorkspaceSession().terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId?.[TEST_LEAF_1]
  ).toBeUndefined()

  expect(
    await store.persistPtyBinding({
      worktreeId: worktree,
      tabId,
      leafId: TEST_LEAF_1,
      ptyId: 'new-pty',
      incarnationId: 'new-incarnation'
    })
  ).toBe(true)

  const check = () => {
    const current = store.getWorkspaceSession()
    expect(current.tabsByWorktree[worktree]?.find((row) => row.id === tabId)?.ptyId).toBe('new-pty')
    expect(current.terminalLayoutsByTabId[tabId]?.ptyIdsByLeafId?.[TEST_LEAF_1]).toBe('new-pty')
    expect(current.terminalPtyIncarnationsByPaneKey?.[`${tabId}:${TEST_LEAF_1}`]).toBe(
      'new-incarnation'
    )
    expect(current.unifiedTabs?.[worktree]?.find((row) => row.entityId === tabId)).toMatchObject({
      groupId
    })
    expect(
      current.tabGroups?.[worktree]?.find((group) => group.id === groupId)?.tabOrder
    ).toContain(canonicalRow!.id)
    expect(collectTabGroupLayoutGroupIds(current.tabGroupLayouts?.[worktree]).has(groupId)).toBe(
      true
    )
  }
  store.setWorkspaceSession(stale)
  check()
  store.patchWorkspaceSession({
    unifiedTabs: { ...stale.unifiedTabs, [worktree]: [] },
    tabGroups: { ...stale.tabGroups, [worktree]: [] },
    tabGroupLayouts: {}
  })
  check()
  await store.flushPendingOrThrowAsync()
  const durable = readState().workspaceSession
  expect(durable.tabsByWorktree[worktree]).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: tabId, ptyId: 'new-pty' })])
  )
  expect(
    durable.tabGroups[worktree].find((group: { id: string }) => group.id === groupId).tabOrder
  ).toContain(canonicalRow!.id)
})

it('does not restore an old incarnation onto a host-admitted unbound pane', async () => {
  const { store, readState } = await fixture()
  store.setWorkspaceSession({
    ...store.getWorkspaceSession(),
    terminalTopologyRevisionByRepoId: { 'repo-local': 1 }
  })
  expect(
    await store.admitTerminalPane({
      type: 'createTerminalTab',
      workspace: worktree,
      tabId,
      leafId: TEST_LEAF_1
    })
  ).toBe('admitted')
  const admitted = structuredClone(store.getWorkspaceSession())
  const paneKey = tabId + ':' + TEST_LEAF_1
  const staleIncarnations = {
    ...admitted.terminalPtyIncarnationsByPaneKey,
    [paneKey]: 'retired-incarnation'
  }
  store.setWorkspaceSession({ ...admitted, terminalPtyIncarnationsByPaneKey: staleIncarnations })
  expect(store.getWorkspaceSession().terminalPtyIncarnationsByPaneKey?.[paneKey]).toBeUndefined()
  store.patchWorkspaceSession({ terminalPtyIncarnationsByPaneKey: staleIncarnations })
  expect(store.getWorkspaceSession().terminalPtyIncarnationsByPaneKey?.[paneKey]).toBeUndefined()
  await store.flushPendingOrThrowAsync()
  expect(readState().workspaceSession.terminalPtyIncarnationsByPaneKey?.[paneKey]).toBeUndefined()
})

it('restores a usable active group when a delayed save references a removed group', async () => {
  const { store, readState } = await fixture()
  store.setWorkspaceSession({
    ...store.getWorkspaceSession(),
    terminalTopologyRevisionByRepoId: { 'repo-local': 1 }
  })
  const stale = structuredClone(store.getWorkspaceSession())
  expect(
    await store.admitTerminalPane({
      type: 'createTerminalTab',
      workspace: worktree,
      tabId,
      leafId: TEST_LEAF_1
    })
  ).toBe('admitted')
  const admitted = structuredClone(store.getWorkspaceSession())
  const row = admitted.unifiedTabs![worktree]!.find((row) => row.entityId === tabId)!
  const staleGroupState = {
    unifiedTabs: { ...stale.unifiedTabs, [worktree]: [] },
    tabGroups: { ...stale.tabGroups, [worktree]: [] },
    tabGroupLayouts: {},
    activeGroupIdByWorktree: { ...stale.activeGroupIdByWorktree, [worktree]: 'retired-group' },
    activeTabIdByWorktree: { ...stale.activeTabIdByWorktree, [worktree]: tabId }
  }
  store.patchWorkspaceSession(staleGroupState)
  expect(store.getWorkspaceSession().activeGroupIdByWorktree?.[worktree]).toBe(row.groupId)
  store.patchWorkspaceSession({ activeGroupIdByWorktree: staleGroupState.activeGroupIdByWorktree })
  expect(store.getWorkspaceSession().activeGroupIdByWorktree?.[worktree]).toBe(row.groupId)
  await store.flushPendingOrThrowAsync()
  expect(readState().workspaceSession.activeGroupIdByWorktree[worktree]).toBe(row.groupId)
})

it('keeps a newer host-authored binding in a different repository when rebasing a stale one', () => {
  const prior = makeSessionWithTerminalBuffers()
  const localPane = 'local-tab:' + TEST_LEAF_1
  const otherPane = 'remote-tab:' + TEST_LEAF_2
  prior.terminalTopologyRevisionByRepoId = { 'local-repo': 2, 'remote-repo': 2 }
  prior.terminalPtyIncarnationsByPaneKey = {
    [localPane]: 'local-original',
    [otherPane]: 'other-original'
  }
  const next = structuredClone(prior)
  next.terminalTopologyRevisionByRepoId = { 'local-repo': 1, 'remote-repo': 3 }
  next.terminalPtyIncarnationsByPaneKey = { [localPane]: 'stale', [otherPane]: 'other-new' }
  next.terminalLayoutsByTabId['remote-tab']!.ptyIdsByLeafId = { [TEST_LEAF_2]: 'other-pty-new' }
  next.tabsByWorktree['remote-repo::/remote']![0]!.ptyId = 'other-pty-new'
  const rebased = rebaseWorkspaceSessionTerminalMembership(next, prior)
  expect(rebased.terminalPtyIncarnationsByPaneKey).toEqual({
    [localPane]: 'local-original',
    [otherPane]: 'other-new'
  })
  expect(rebased.terminalLayoutsByTabId['remote-tab']?.ptyIdsByLeafId).toEqual({
    [TEST_LEAF_2]: 'other-pty-new'
  })
  // A newly bound pane without an incarnation must not inherit the prior one.
  delete next.terminalPtyIncarnationsByPaneKey[otherPane]
  expect(
    rebaseWorkspaceSessionTerminalMembership(next, prior).terminalPtyIncarnationsByPaneKey
  ).toEqual({ [localPane]: 'local-original' })
  // Compatibility: an omitted stamp on an unchanged binding survives.
  next.terminalLayoutsByTabId['remote-tab']!.ptyIdsByLeafId = { [TEST_LEAF_2]: 'remote-pty' }
  next.tabsByWorktree['remote-repo::/remote']![0]!.ptyId = 'remote-pty'
  expect(
    rebaseWorkspaceSessionTerminalMembership(next, prior).terminalPtyIncarnationsByPaneKey
  ).toEqual({ [localPane]: 'local-original', [otherPane]: 'other-original' })
})
