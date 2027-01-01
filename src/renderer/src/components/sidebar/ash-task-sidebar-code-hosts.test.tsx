// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { SidebarTaskNavButton } from './SidebarTaskNavButton'
import { createUiTaskActions } from '@/store/slices/ui/ui-slice-task-actions'
import type { UISliceGet, UISliceSet } from '@/store/slices/ui/ui-slice-contract'
import { PER_REPO_FETCH_LIMIT } from '../../../../shared/work-items'

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  checkLinearConnection: vi.fn(),
  prefetchLinearIssues: vi.fn(),
  refreshPreflightStatus: vi.fn(),
  prefetchWorkItems: vi.fn(),
  updateSettings: vi.fn(),
  recordViewVisit: vi.fn(),
  recordFeatureInteraction: vi.fn()
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: unknown) => unknown) => selector(fixture.state)
}))
vi.mock('@/store/selectors', () => ({
  useRepoMap: () => new Map([['fixture-repo', (fixture.state.repos as unknown[])[0]]])
}))
vi.mock('@/lib/local-preflight-context', async () => ({
  getLocalPreflightContext: () => ({ runtimeContextKey: 'current-host' }),
  ...(await import('@/lib/local-preflight-context-key'))
}))
vi.mock('@/lib/new-workspace', async () => ({
  PER_REPO_FETCH_LIMIT: (await import('../../../../shared/work-items')).PER_REPO_FETCH_LIMIT
}))
vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: () => null,
  ContextMenuItem: () => null
}))

const repo = { id: 'fixture-repo', path: 'C:/synthetic/project', kind: 'git' }

function mountSidebar(options: {
  settings?: unknown
  glabInstalled?: boolean
  current?: boolean
  linearConnected?: boolean
}) {
  const set = ((patch: unknown) => {
    const update = typeof patch === 'function' ? patch(fixture.state) : patch
    fixture.state = { ...fixture.state, ...(update as object) }
  }) as UISliceSet
  const get = (() => fixture.state) as unknown as UISliceGet
  fixture.state = {
    ...createUiTaskActions(set, get),
    repos: [repo],
    activeRepoId: repo.id,
    settings: options.settings,
    preflightStatus: { glab: { installed: options.glabInstalled ?? false } },
    preflightStatusContextKey: options.current === false ? 'previous-host' : 'current-host',
    preflightStatusChecked: true,
    linearStatus: { connected: options.linearConnected ?? false },
    linearStatusChecked: false,
    checkLinearConnection: fixture.checkLinearConnection,
    prefetchLinearIssues: fixture.prefetchLinearIssues,
    refreshPreflightStatus: fixture.refreshPreflightStatus,
    prefetchWorkItems: fixture.prefetchWorkItems,
    updateSettings: fixture.updateSettings,
    recordViewVisit: fixture.recordViewVisit,
    recordFeatureInteraction: fixture.recordFeatureInteraction,
    featureInteractions: {},
    worktreeNavHistory: ['terminal'],
    worktreeNavHistoryIndex: 0
  }
  return render(<SidebarTaskNavButton />)
}

function expectNoRemovedProviders() {
  expect(screen.queryByRole('button', { name: 'Open Jira tasks' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Open Linear tasks' })).toBeNull()
  expect(fixture.checkLinearConnection).not.toHaveBeenCalled()
  expect(fixture.prefetchLinearIssues).not.toHaveBeenCalled()
  expect(fixture.updateSettings).not.toHaveBeenCalled()
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Ash sidebar Tasks code-host boundary', () => {
  it('offers GitHub only on a fresh profile with no GitLab install', () => {
    mountSidebar({})
    expect(screen.getByRole('button', { name: 'Open GitHub tasks' })).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Open GitLab tasks' })).toBeNull()
    expectNoRemovedProviders()
    fireEvent.click(screen.getByRole('button', { name: 'Tasks' }))
    expect(fixture.state.activeView).toBe('tasks')
    expect(fixture.state.taskPageData).toEqual({})
    expect(fixture.prefetchWorkItems).toHaveBeenCalledWith(
      repo.id,
      repo.path,
      PER_REPO_FETCH_LIMIT,
      'is:issue is:open',
      { sourceContext: null }
    )
    expectNoRemovedProviders()
  })

  it.each(['linear', 'jira'] as const)(
    'main Tasks click never prefetches a retired saved %s default',
    (defaultTaskSource) => {
      const settings = { visibleTaskProviders: ['linear', 'jira'], defaultTaskSource }
      mountSidebar({ settings, linearConnected: true })
      fireEvent.click(screen.getByRole('button', { name: 'Tasks' }))
      expect(fixture.state.activeView).toBe('tasks')
      expect(fixture.state.taskPageData).toEqual({})
      expect(fixture.state.settings).toBe(settings)
      expect(fixture.recordViewVisit).toHaveBeenCalledWith('tasks')
      expectNoRemovedProviders()
      expect(screen.getByRole('button', { name: 'Open GitHub tasks' })).toBeDefined()
      expect(fixture.prefetchWorkItems).toHaveBeenCalledWith(
        repo.id,
        repo.path,
        PER_REPO_FETCH_LIMIT,
        'is:issue is:open',
        { sourceContext: null }
      )
    }
  )

  it('keeps current GitHub/GitLab shortcuts keyboard-reachable with exact navigation data', () => {
    const settings = { visibleTaskProviders: ['github', 'gitlab'], defaultTaskSource: 'gitlab' }
    mountSidebar({ settings, glabInstalled: true })
    const gitlab = screen.getByRole('button', { name: 'Open GitLab tasks' })
    gitlab.focus()
    expect(document.activeElement).toBe(gitlab)
    fireEvent.click(gitlab)
    expect(fixture.state.taskPageData).toEqual({ taskSource: 'gitlab' })
    expect(fixture.prefetchWorkItems).not.toHaveBeenCalled()
    const github = screen.getByRole('button', { name: 'Open GitHub tasks' })
    github.focus()
    expect(document.activeElement).toBe(github)
    fireEvent.click(github)
    expect(fixture.state.taskPageData).toEqual({ taskSource: 'github' })
    expect(fixture.prefetchWorkItems).toHaveBeenCalledWith(
      repo.id,
      repo.path,
      PER_REPO_FETCH_LIMIT,
      'is:issue is:open',
      { sourceContext: null }
    )
    expect(fixture.state.settings).toBe(settings)
    expect(fixture.refreshPreflightStatus).not.toHaveBeenCalled()
    expectNoRemovedProviders()
  })

  it('refuses stale GitLab availability, refreshes, and prefetches the supported fallback', () => {
    const settings = { visibleTaskProviders: ['github', 'gitlab'], defaultTaskSource: 'gitlab' }
    mountSidebar({ settings, glabInstalled: true, current: false })
    expect(screen.queryByRole('button', { name: 'Open GitLab tasks' })).toBeNull()
    expect(fixture.refreshPreflightStatus).toHaveBeenCalledOnce()
    fireEvent.focus(screen.getByRole('button', { name: 'Tasks' }))
    expect(fixture.prefetchWorkItems).toHaveBeenCalledWith(
      repo.id,
      repo.path,
      PER_REPO_FETCH_LIMIT,
      'is:issue is:open'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Tasks' }))
    expect(fixture.prefetchWorkItems).toHaveBeenCalledWith(
      repo.id,
      repo.path,
      PER_REPO_FETCH_LIMIT,
      'is:issue is:open',
      { sourceContext: null }
    )
    expect(fixture.state.taskPageData).toEqual({})
    expect(fixture.state.settings).toBe(settings)
    expectNoRemovedProviders()
  })
})
