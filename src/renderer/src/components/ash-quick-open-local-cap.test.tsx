// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { QUICK_OPEN_LISTING_MAX_RESULTS } from '../../../shared/quick-open-listing-limits'
import QuickOpen from './QuickOpen'
import { getCappedLocalSearch } from './quick-open-capped-local-listing'

const roots = { checkout: '/fixture/checkout', other: '/fixture/other' }
const target = 'src/ZebraQuestNotebook.ts'
const fileLabel = /ZebraQuestNotebook\.ts/
let recentPaths: readonly string[] = []
const { openQuickOpenFile, closeModal, listFiles, cancelListFiles, selectWorkspace } = vi.hoisted(
  () => ({
    openQuickOpenFile: vi.fn(),
    closeModal: vi.fn(),
    listFiles: vi.fn<Window['api']['fs']['listFiles']>(),
    cancelListFiles: vi.fn<Window['api']['fs']['cancelListFiles']>(),
    selectWorkspace: { current: (_id: string): void => {} }
  })
)

vi.mock('@/store', async () => {
  const { create } = await import('zustand')
  const useAppStore = create(() => ({
    activeModal: 'quick-open',
    activeWorktreeId: 'checkout',
    settings: { showGitIgnoredFiles: false, followSymlinkedDirectories: false },
    closeModal
  }))
  selectWorkspace.current = (id) => useAppStore.setState({ activeWorktreeId: id })
  return { useAppStore }
})

vi.mock('@/store/selectors', async () => {
  const { useAppStore } = await import('@/store')
  const worktree = (id: string | null) =>
    id === 'checkout' || id === 'other' ? { id, path: roots[id] } : null
  return {
    useActiveWorktree: () => worktree(useAppStore((state) => state.activeWorktreeId)),
    useFileListWorktree: worktree,
    useWorktreesForRepo: () => [],
    selectFileListWorktree: (_state: unknown, id: string | null) => worktree(id)
  }
})

vi.mock('./right-sidebar/file-explorer/navigation/file-explorer-operation-owner', () => ({
  useFileListOperationOwner: () => ({ kind: 'local' }),
  getFileExplorerOperationOwnerFromState: () => ({ kind: 'local' }),
  getFileExplorerOperationRoute: () => ({ target: { kind: 'local' } }),
  getFileExplorerOwnerUnresolvedMessage: () => 'unresolved'
}))

vi.mock('@/lib/quick-open-file-history', () => ({
  useQuickOpenHistory: () => recentPaths
}))

vi.mock('./quick-open-file-navigation', () => ({ openQuickOpenFile }))

function mount() {
  vi.stubGlobal('api', { fs: { listFiles, cancelListFiles: cancelListFiles.mockResolvedValue() } })
  render(
    <TooltipProvider>
      <QuickOpen />
    </TooltipProvider>
  )
  return screen.getByRole<HTMLInputElement>('combobox')
}

function cappedInventory() {
  return Array.from({ length: QUICK_OPEN_LISTING_MAX_RESULTS }, (_, i) => `file-${i}.txt`)
}

afterEach(() => {
  cleanup()
  selectWorkspace.current('checkout')
  recentPaths = []
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('finds a fuzzy match after the capped local inventory through the ordinary Go to File modal', async () => {
  const held = Promise.withResolvers<string[]>()
  listFiles.mockImplementation((args) =>
    args.searchQuery ? held.promise : Promise.resolve(cappedInventory())
  )
  openQuickOpenFile.mockResolvedValue(undefined)
  const input = mount()
  await screen.findByText(/More matches may be available/i)
  fireEvent.change(input, { target: { value: 'zqn:37' } })
  expect(listFiles).toHaveBeenCalledTimes(1)

  await vi.waitFor(() =>
    expect(listFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        rootPath: roots.checkout,
        searchQuery: 'zqn:37',
        includeIgnored: false,
        followSymlinks: false
      })
    )
  )
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openQuickOpenFile).not.toHaveBeenCalled()
  await act(async () => held.resolve([target]))
  expect(await screen.findByRole('option', { name: fileLabel })).toBeTruthy()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openQuickOpenFile).toHaveBeenCalledExactlyOnceWith(
    target,
    'checkout',
    roots.checkout,
    { pathQuery: 'zqn', line: 37 },
    'zqn:37',
    expect.any(Function)
  )
})

it('keeps a complete local inventory client-side', async () => {
  listFiles.mockResolvedValue([target])
  const input = mount()
  await screen.findByRole('option', { name: fileLabel })
  fireEvent.change(input, { target: { value: 'zqn' } })
  expect(await screen.findByRole('option', { name: fileLabel })).toBeTruthy()
  expect(listFiles).toHaveBeenCalledTimes(1)
})

it('cancels the exact ranked request on workspace change and ignores its delayed result', async () => {
  const held = Promise.withResolvers<string[]>()
  listFiles.mockImplementation((args) => {
    if (args.rootPath === roots.other) {
      return Promise.resolve(['other.txt'])
    }
    return args.searchQuery ? held.promise : Promise.resolve(cappedInventory())
  })
  const input = mount()
  await screen.findByText(/More matches may be available/i)
  fireEvent.change(input, { target: { value: 'zqn' } })
  await vi.waitFor(() =>
    expect(listFiles.mock.calls.some(([args]) => args.searchQuery === 'zqn')).toBe(true)
  )
  const issued = listFiles.mock.calls.find(([args]) => args.searchQuery === 'zqn')?.[0]
  expect(issued?.requestToken).toEqual(expect.any(String))
  await act(async () => selectWorkspace.current('other'))
  await act(async () => held.resolve([target]))
  expect(cancelListFiles).toHaveBeenCalledWith({ requestToken: issued?.requestToken })
  expect(screen.queryByRole('option', { name: fileLabel })).toBeNull()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openQuickOpenFile).not.toHaveBeenCalled()
})

it('keeps Explorer subset matching separate from Go to File fuzzy matching', () => {
  const inventory = { key: 'scoped-inventory', hostFilterFailed: false }
  expect(getCappedLocalSearch(inventory, inventory.key, 'Src  ZQN ', 'name')).toEqual({
    nameFilter: 'src zqn',
    pathQuery: ''
  })
  expect(getCappedLocalSearch(inventory, inventory.key, 'Src  ZQN ', 'path')).toEqual({
    nameFilter: '',
    pathQuery: 'Src  ZQN'
  })
  expect(getCappedLocalSearch(inventory, 'replacement', 'zqn', 'path').pathQuery).toBe('')
  expect(
    getCappedLocalSearch({ ...inventory, hostFilterFailed: true }, inventory.key, 'zqn', 'name')
      .nameFilter
  ).toBe('')
})

it('opens the already supported relative colon literal rather than a top-50 fuzzy line rival', async () => {
  const literal = 'foo:12'
  const crowd = Array.from({ length: 60 }, (_, i) => `0-foo-${i}.txt`)
  const inventory = cappedInventory()
  inventory[0] = literal
  const recentRival = '0-foo:12-shadow.txt'
  recentPaths = [recentRival]
  listFiles.mockImplementation(({ searchQuery, maxResults, candidatePaths }) =>
    Promise.resolve(
      candidatePaths
        ? [recentRival]
        : searchQuery === literal
          ? [literal]
          : searchQuery
            ? crowd.slice(0, maxResults)
            : inventory
    )
  )
  openQuickOpenFile.mockResolvedValue(undefined)
  const input = mount()
  await screen.findByRole('option', { name: recentRival })
  fireEvent.change(input, { target: { value: literal } })
  await vi.waitFor(() =>
    expect(listFiles.mock.calls.some(([args]) => args.searchQuery !== undefined)).toBe(true)
  )
  await vi.waitFor(() =>
    expect(listFiles.mock.calls.some(([args]) => args.candidatePaths?.includes(recentRival))).toBe(
      true
    )
  )
  await vi.waitFor(() =>
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('false')
  )
  expect(screen.queryByRole('option', { name: recentRival })).toBeNull()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openQuickOpenFile).toHaveBeenCalledExactlyOnceWith(
    literal,
    'checkout',
    roots.checkout,
    { pathQuery: literal },
    literal,
    expect.any(Function)
  )
})

it.each([
  {
    cache: 'stale positive',
    cachedLiteral: true,
    freshLiteral: false,
    expectedPath: 'foo.ts',
    expectedTarget: { pathQuery: 'foo', line: 12 }
  },
  {
    cache: 'stale negative',
    cachedLiteral: false,
    freshLiteral: true,
    expectedPath: 'foo:12',
    expectedTarget: { pathQuery: 'foo:12' }
  }
])(
  'takes the literal decision from the current scan, not a $cache recent',
  async ({ cachedLiteral, freshLiteral, expectedPath, expectedTarget }) => {
    const literal = 'foo:12'
    const marker = 'cache-ready.txt'
    const held = Promise.withResolvers<string[]>()
    recentPaths = [literal, marker]
    listFiles.mockImplementation(({ searchQuery, candidatePaths }) => {
      if (candidatePaths) {
        return Promise.resolve(cachedLiteral ? [literal, marker] : [marker])
      }
      return searchQuery === undefined ? Promise.resolve(cappedInventory()) : held.promise
    })
    openQuickOpenFile.mockResolvedValue(undefined)

    const input = mount()
    // The marker is not in the capped inventory; seeing it proves the real recent cache settled.
    await screen.findByRole('option', { name: marker })
    expect(Boolean(screen.queryByRole('option', { name: literal }))).toBe(cachedLiteral)
    fireEvent.change(input, { target: { value: literal } })
    await vi.waitFor(() =>
      expect(listFiles.mock.calls.some(([args]) => args.searchQuery === literal)).toBe(true)
    )
    await act(async () => {
      // The same owner/options now see different file eligibility (for example, after an ignore edit).
      held.resolve(freshLiteral ? [literal] : ['foo.ts'])
    })
    expect(listFiles.mock.calls.filter(([args]) => args.candidatePaths !== undefined)).toHaveLength(
      1
    )
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(openQuickOpenFile).toHaveBeenCalledExactlyOnceWith(
      expectedPath,
      'checkout',
      roots.checkout,
      expectedTarget,
      literal,
      expect.any(Function)
    )
    expect(Boolean(screen.queryByRole('option', { name: literal }))).toBe(freshLiteral)
  }
)
