import { expect, it, vi } from 'vitest'
import { fixture } from './profile-state-delayed-authority-fixture'
import { TEST_LEAF_1 } from '../persistence-session-fixtures'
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
