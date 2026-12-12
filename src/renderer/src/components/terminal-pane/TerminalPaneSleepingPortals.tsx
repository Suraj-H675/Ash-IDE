import { createPortal } from 'react-dom'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import type { ManagedPane } from '@/lib/pane-manager/pane-manager'
import { useHistoryOnlyQuitPane, usePaneSpawnDeferral } from '@/lib/pane-spawn-deferral-registry'
import { useAppStore } from '@/store'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { TerminalSleepingPaneOverlay } from './TerminalSleepingPaneOverlay'
import type { TerminalPaneController } from './use-terminal-pane-controller'

function SavedAgentHistoryNotice(): React.JSX.Element {
  return (
    <div className="absolute inset-x-2 top-2 z-40 flex items-center justify-between gap-2 rounded-md border border-border bg-card p-2 text-sm text-card-foreground">
      <p role="status">
        {translate(
          'terminal.savedAgentHistory.notStarted',
          'This saved agent wasn’t started. Open Agents to view its history or choose Resume if available.'
        )}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => useAppStore.getState().showAiVaultSearch()}
      >
        {translate('terminal.savedAgentHistory.openAgents', 'Open Agents')}
      </Button>
    </div>
  )
}

function SleepingPanePortal({
  pane,
  tabId
}: {
  pane: ManagedPane
  tabId: string
}): React.JSX.Element | null {
  const key = makePaneKey(tabId, pane.leafId)
  const deferral = usePaneSpawnDeferral(key)
  const historyOnly = useHistoryOnlyQuitPane(key, pane.terminal)
  if (historyOnly) {
    return createPortal(
      <SavedAgentHistoryNotice />,
      pane.container,
      `saved-agent-history-${pane.id}`
    )
  }
  if (!deferral || deferral.resuming) {
    return null
  }
  return createPortal(
    <TerminalSleepingPaneOverlay
      reason={deferral.reason}
      onResume={deferral.resume}
      onResumeAutomaticRestores={deferral.resumeAutomaticRestores}
    />,
    pane.container,
    `sleeping-pane-${pane.id}`
  )
}

export function TerminalPaneSleepingPortals({
  controller
}: {
  controller: TerminalPaneController
}): React.JSX.Element {
  const { managedPanes, tabId } = controller
  return (
    <>
      {managedPanes.map((pane) => (
        <SleepingPanePortal key={pane.id} pane={pane} tabId={tabId} />
      ))}
    </>
  )
}
