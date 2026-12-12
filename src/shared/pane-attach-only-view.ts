import type { SleepingAgentSessionRecord } from './agent-session/lifecycle/agent-session-resume'

/** A window's attach-only view of a pane found no live terminal: main starts it, never the window. */
export const PANE_NOT_LIVE_ERROR = 'terminal_pane_not_live'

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
