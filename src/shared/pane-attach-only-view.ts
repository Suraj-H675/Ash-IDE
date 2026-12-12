import type { SleepingAgentSessionRecord } from './agent-session/lifecycle/agent-session-resume'
import { collectLeafIds } from './workspace-layout/terminal-pane-layout-tree'
import type { TerminalLayoutSnapshot } from './workspace-layout/terminal-tab-types'

/** A window's attach-only view of a pane found no live terminal: main starts it, never the window. */
export const PANE_NOT_LIVE_ERROR = 'terminal_pane_not_live'

/** A split's tab-level PTY may be a sibling, never a fallback for an unbound leaf. */
export function ownsSavedAgentPty(
  layout: TerminalLayoutSnapshot | undefined,
  tabPtyId: string | null | undefined,
  leafId: string,
  sessionId: string
): boolean {
  const bindings = layout?.ptyIdsByLeafId
  if (!layout?.root || bindings?.[leafId] !== sessionId) {
    return false
  }
  const leaves = collectLeafIds(layout.root)
  return (
    leaves.includes(leafId) &&
    new Set(leaves).size === leaves.length &&
    !leaves.some((id) => id !== leafId && bindings[id] === sessionId) &&
    (!tabPtyId || leaves.some((id) => bindings[id] === tabPtyId))
  )
}

/** A saved agent can only identify a view, never supply startup instructions. */
export type SavedAgentReference = Pick<SleepingAgentSessionRecord, 'agent' | 'providerSession'>
export type SavedAgentView = SavedAgentReference & {
  worktreeId: string
  tabId: string
  leafId: string
  sessionId: string
  cols: number
  rows: number
}
