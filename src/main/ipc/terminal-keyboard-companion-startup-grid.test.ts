import { expect, it } from 'vitest'
import { trackCompanionStartupGrid } from './terminal-keyboard-companion-startup-grid'

it('refuses old paint receipts even when the latest resize has the same dimensions', () => {
  const original = { cols: 80, rows: 24 }
  const tiled = { cols: 65, rows: 16 }
  const grid = trackCompanionStartupGrid(original)

  expect(grid.refresh(tiled)).toBe(true)
  const first = grid.pending
  expect(grid.refresh(original)).toBe(false)
  expect(grid.refresh(tiled)).toBe(false)
  expect(grid.pending).toEqual(first)
  expect(grid.pending).not.toBe(first)
  expect(grid.painted(tiled, first)).toBe('stale')
  expect(grid.size).toBe(original)
  expect(grid.painted(tiled, grid.pending)).toBe('refreshed')
  expect(grid.size).toBe(tiled)
  expect(grid.pending).toBeUndefined()
  expect(grid.painted(tiled, first)).toBe('stale')
})
