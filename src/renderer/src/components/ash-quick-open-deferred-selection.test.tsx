// @vitest-environment happy-dom

import { Suspense } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import QuickOpen from './QuickOpen'

const paths = ['old-note.txt', 'new-note.txt']
const { openQuickOpenFile } = vi.hoisted(() => ({ openQuickOpenFile: vi.fn() }))
let deferredListing: { pathQuery: string; ready: Promise<void> } | null

vi.mock('@/store', async () => {
  const { create } = await import('zustand')
  const useAppStore = create(() => ({
    activeModal: 'quick-open',
    activeWorktreeId: 'local-checkout',
    closeModal: vi.fn()
  }))
  return { useAppStore }
})

vi.mock('@/store/selectors', () => {
  const worktree = { id: 'local-checkout', path: '/fixture/checkout' }
  return {
    useActiveWorktree: () => worktree,
    selectFileListWorktree: () => worktree
  }
})

vi.mock('./right-sidebar/file-explorer/navigation/file-explorer-operation-owner', () => ({
  getFileExplorerOperationOwnerFromState: () => ({ kind: 'local' })
}))

vi.mock('@/lib/quick-open-file-history', () => {
  const empty: string[] = []
  return { useQuickOpenHistory: () => empty }
})

vi.mock('./quick-open-file-list', () => ({
  useRuntimeFileListForWorktree: ({ query }: { query: string }) => {
    // Hold just the background render. React's real useDeferredValue keeps the old
    // results mounted while urgently publishing the input itself.
    if (deferredListing && query === deferredListing.pathQuery) {
      throw deferredListing.ready
    }
    return { files: paths, loading: false, loadError: null, truncated: false, recentError: null }
  }
}))

vi.mock('./quick-open-file-navigation', () => ({ openQuickOpenFile }))

afterEach(() => {
  cleanup()
  deferredListing = null
  openQuickOpenFile.mockReset()
})

it.each([
  { query: 'new-note', pathQuery: 'new-note', file: 'new-note.txt', location: {} },
  {
    query: 'old-note.txt:12:3',
    pathQuery: 'old-note.txt',
    file: 'old-note.txt',
    location: { line: 12, column: 3 }
  }
])('uses only the ready results for $query', async ({ query, pathQuery, file, location }) => {
  openQuickOpenFile.mockResolvedValue(undefined)
  const deferred = Promise.withResolvers<void>()
  deferredListing = { pathQuery, ready: deferred.promise }
  render(
    <Suspense fallback={null}>
      <TooltipProvider>
        <QuickOpen />
      </TooltipProvider>
    </Suspense>
  )
  const input = screen.getByRole<HTMLInputElement>('combobox')
  fireEvent.change(input, { target: { value: 'old-note' } })
  const originalRow = await screen.findByRole('option', { name: 'old-note.txt' })
  expect(originalRow.getAttribute('aria-selected')).toBe('true')
  expect(screen.queryByRole('option', { name: 'new-note.txt' })).toBeNull()

  fireEvent.change(input, { target: { value: query } })
  expect(input.value).toBe(query)
  const staleRow = screen.getByRole('option', { name: 'old-note.txt' })
  expect(screen.queryByRole('option', { name: 'new-note.txt' })).toBeNull()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openQuickOpenFile).not.toHaveBeenCalled()
  fireEvent.click(staleRow)
  expect(openQuickOpenFile).not.toHaveBeenCalled()
  expect(staleRow.getAttribute('aria-disabled')).toBe('true')
  expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true')

  await act(async () => {
    deferredListing = null
    deferred.resolve()
  })
  const currentRow = await screen.findByRole('option', { name: file })
  if (file === 'old-note.txt') {
    expect(currentRow).toBe(originalRow)
  }
  expect(currentRow.getAttribute('aria-disabled')).toBe('false')
  expect(currentRow.getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('false')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openQuickOpenFile).toHaveBeenCalledExactlyOnceWith(
    file,
    'local-checkout',
    '/fixture/checkout',
    { pathQuery, ...location },
    query,
    expect.any(Function)
  )
})
