import type { ManagedPane, PaneManager } from '@/lib/pane-manager/pane-manager'
import { clearTerminalScrollbackAndFollowOutput } from '@/lib/pane-manager/terminal-scrollback-clear'
import {
  captureTerminalStructuralScrollIntent,
  isTerminalScrollIntentKeyBindingCurrent,
  isTerminalStructuralScrollIntentCurrent
} from '@/lib/pane-manager/terminal-scroll-intent'
import { isTerminalScrollIntentRebuildInFlight } from '@/lib/pane-manager/terminal-scroll-intent-rebuild'
import { isTerminalWritePipelineCertifiedDead } from '@/lib/pane-manager/terminal-write-pipeline-health'
import { isXtermInstanceDisposed } from '@/lib/pane-manager/xterm-instance-disposed'
import { writeXtermParseBarrier } from '@/lib/pane-manager/xterm-parse-barrier'
import { runGuardedWriteCompletionStep } from '@/lib/pane-manager/xterm-write-callback-guard'

const normalParkReplayByTerminal = new WeakMap<ManagedPane['terminal'], { pending: boolean }>()

/** Track the exact normal-buffer, client-local history write, not transport or alternate-screen replay. */
export function trackNormalParkReplay(
  terminal: ManagedPane['terminal'],
  write: () => Promise<void>
): void {
  const receipt = { pending: true }
  normalParkReplayByTerminal.set(terminal, receipt)
  const settle = () => {
    receipt.pending = false
  }
  try {
    void write().then(settle, settle)
  } catch (error) {
    settle()
    throw error
  }
}

/** Clear visible history, then finish already queued normal history before later writes. */
export function clearMountedPaneScrollback(
  pane: ManagedPane,
  managerRef: Readonly<{ current: PaneManager | null }>
): void {
  const manager = managerRef.current
  const terminal = pane.terminal
  clearTerminalScrollbackAndFollowOutput(terminal)
  const replay = normalParkReplayByTerminal.get(terminal)
  const usableNormal = () =>
    !isXtermInstanceDisposed(terminal) &&
    !isTerminalWritePipelineCertifiedDead(terminal) &&
    terminal.buffer.active.type === 'normal'
  if (!manager || !replay?.pending || !usableNormal()) {
    return
  }
  const intent = captureTerminalStructuralScrollIntent(terminal)
  if (!intent) {
    return
  }
  // A later wheel/keyboard scroll takes precedence over this supplemental
  // clear. xterm.clear() itself resets the active buffer and its viewport.
  runGuardedWriteCompletionStep('queue-clear-replay-barrier', () =>
    writeXtermParseBarrier(terminal, () =>
      runGuardedWriteCompletionStep('clear-replayed-scrollback', () => {
        if (
          managerRef.current === manager &&
          normalParkReplayByTerminal.get(terminal) === replay &&
          usableNormal() &&
          !isTerminalScrollIntentRebuildInFlight(terminal) &&
          isTerminalScrollIntentKeyBindingCurrent(terminal) &&
          isTerminalStructuralScrollIntentCurrent(terminal, intent) &&
          manager
            .getPanes()
            .some(
              ({ id, leafId, terminal: live }) =>
                id === pane.id && leafId === pane.leafId && live === terminal
            )
        ) {
          clearTerminalScrollbackAndFollowOutput(terminal)
        }
      })
    )
  )
}
