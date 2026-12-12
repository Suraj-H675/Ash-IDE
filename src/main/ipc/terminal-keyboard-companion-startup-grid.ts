import type { TerminalCompanionFrame } from '../../shared/terminal/replay/terminal-keyboard-companion'

export type Grid = Pick<TerminalCompanionFrame, 'cols' | 'rows'>

export const sameGrid = (a: Grid, b: Grid) => a.cols === b.cols && a.rows === b.rows

/** A companion follows the opener's grid only while it has never owned input. */
export function trackCompanionStartupGrid(initial: Grid) {
  let size = initial
  let pending: Grid | undefined
  let fixed = false
  return {
    get size() {
      return size
    },
    get pending() {
      return pending
    },
    get fixed() {
      return fixed
    },
    lock() {
      fixed = true
    },
    refresh(next: Grid): boolean {
      const began = pending === undefined
      // Identity fences samples and paints even when the opener resizes A → B → A.
      pending = { cols: next.cols, rows: next.rows }
      return began
    },
    painted(grid: Grid, receipt: Grid | undefined): 'stale' | 'current' | 'refreshed' {
      if (receipt !== pending) {
        return 'stale'
      }
      if (!receipt) {
        return 'current'
      }
      size = grid
      pending = undefined
      return 'refreshed'
    }
  }
}
