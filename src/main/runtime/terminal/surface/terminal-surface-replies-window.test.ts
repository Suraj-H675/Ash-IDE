import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HEADLESS_RUNTIME_WINDOW_ID } from '../../../../shared/runtime-types'
import { TEST_WORKTREE_ID } from '../../orca-runtime-tests/orca-runtime-test-fixtures.spec'
import {
  SURFACE_PTYS,
  SURFACE_TAB_ID,
  captureSurfaceReplies,
  mountedSurfaceGraph,
  recordedSurfaceReplies,
  surfaceRuntime
} from './terminal-surface-replies.test-fixture'

// The recorded reference is the window-owned build's, whatever switch the suite runs with.
vi.mock('../../../../shared/layout-owner-switch', () => ({ ORCA_LAYOUT_OWNER_IS_MAIN: false }))

const golden = (name: string): string => path.join(__dirname, '__fixtures__', name)

function expectRecorded(replies: string, name: string): void {
  if (process.env.ORCA_RECORD_SURFACE_REPLIES === '1') {
    writeFileSync(golden(name), `${JSON.stringify(JSON.parse(replies), null, 2)}\n`)
  }
  expect(replies).toBe(recordedSurfaceReplies(golden(name)))
}

// The window-owned build's replies: the reference a layout-owner build must match byte for byte.
describe('terminal replies today (switch off)', () => {
  it('restores saved split membership exactly once across repeated inventory hydration', async () => {
    const { runtime, store } = surfaceRuntime()
    const saved = structuredClone(store.getSession())
    const layout = saved.terminalLayoutsByTabId[SURFACE_TAB_ID]!
    runtime.syncWindowGraph(HEADLESS_RUNTIME_WINDOW_ID, { tabs: [], leaves: [] })

    const read = () => runtime.listMobileSessionTabs(`id:${TEST_WORKTREE_ID}`)
    const assertRestored = async () => {
      const result = await read()
      expect(result.tabs).toEqual(
        Object.entries(SURFACE_PTYS).map(([leafId, ptyId]) =>
          expect.objectContaining({
            type: 'terminal',
            id: `${SURFACE_TAB_ID}::${leafId}`,
            parentTabId: SURFACE_TAB_ID,
            leafId,
            ptyId,
            parentLayout: layout,
            isActive: leafId === layout.activeLeafId
          })
        )
      )
      expect(result.activeTabId).toBe(`${SURFACE_TAB_ID}::${layout.activeLeafId}`)
      expect(result.tabGroups?.flatMap((group) => group.tabOrder)).toEqual([SURFACE_TAB_ID])
    }
    await assertRestored()
    // A second inventory read and the supported forced reconciliation must not append rows.
    await assertRestored()
    runtime.hydrateHeadlessMobileSessionTabsFromWorkspaceSession(TEST_WORKTREE_ID, { force: true })
    await assertRestored()
    expect(store.getSession()).toEqual(saved)
  })

  it('rejects a superseded renderer graph during replacement but accepts the same current update', async () => {
    const { runtime } = surfaceRuntime()
    runtime.syncWindowGraph(HEADLESS_RUNTIME_WINDOW_ID, { tabs: [], leaves: [] })
    const restored = await runtime.listMobileSessionTabs(`id:${TEST_WORKTREE_ID}`)
    runtime.attachWindow(1)
    const graph = mountedSurfaceGraph()
    expect(restored.tabs).toEqual(
      graph.leaves.map(({ tabId, leafId, ptyId }) =>
        expect.objectContaining({ parentTabId: tabId, leafId, ptyId })
      )
    )
    runtime.syncWindowGraph(1, { ...graph, rendererGeneration: 'old-document' })
    const oldEpoch = runtime['rendererGraphEpoch']
    const fence = runtime.markRendererReloading(1)
    expect(fence).not.toBeNull()
    expect(runtime['rendererGraphEpoch']).toBeGreaterThan(oldEpoch)
    const before = structuredClone({
      tabs: [...runtime['tabs'].values()],
      leaves: [...runtime['leaves'].values()]
    })
    const update = {
      ...graph,
      tabs: graph.tabs.map((tab) => ({ ...tab, title: 'Replacement title' })),
      leaves: graph.leaves.map((leaf) => ({ ...leaf, paneRuntimeId: leaf.paneRuntimeId + 10 }))
    }
    try {
      expect(() =>
        runtime.syncWindowGraph(1, { ...update, rendererGeneration: 'old-document' })
      ).toThrow('Runtime graph publisher belongs to a superseded renderer generation')
      expect({
        tabs: [...runtime['tabs'].values()],
        leaves: [...runtime['leaves'].values()]
      }).toEqual(before)
      expect(runtime.getStatus().graphStatus).toBe('reloading')

      runtime.syncWindowGraph(1, { ...update, rendererGeneration: 'new-document' })
      expect([...runtime['tabs'].values()]).toEqual(update.tabs)
      expect([...runtime['leaves'].values()]).toEqual(
        update.leaves.map((leaf) => expect.objectContaining(leaf))
      )
      expect(runtime.getStatus()).toMatchObject({
        graphStatus: 'ready',
        liveTabCount: 1,
        liveLeafCount: 2
      })
    } finally {
      if (fence) {
        runtime.markRendererReloadCancelled(1, fence)
      }
    }
  })

  it('from a desktop window that mounts both panes', async () => {
    const { runtime } = surfaceRuntime()
    runtime.attachWindow(1)
    runtime.syncWindowGraph(1, mountedSurfaceGraph())
    expectRecorded(await captureSurfaceReplies(runtime), 'terminal-surface-replies-desktop.json')
  })

  it('from a server with no window', async () => {
    const { runtime } = surfaceRuntime()
    runtime.syncWindowGraph(HEADLESS_RUNTIME_WINDOW_ID, { tabs: [], leaves: [] })
    expectRecorded(await captureSurfaceReplies(runtime), 'terminal-surface-replies-headless.json')
  })
})
