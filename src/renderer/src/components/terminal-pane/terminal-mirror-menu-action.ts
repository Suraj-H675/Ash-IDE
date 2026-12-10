import type { ManagedPane } from '@/lib/pane-manager/pane-manager'
import type { PtyTransport } from './pty-transport-types'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'

export function mirrorAction(
  tabId: string,
  pane: ManagedPane | null,
  transports: ReadonlyMap<number, PtyTransport>,
  mode: 'mirror' | 'keyboard' = 'mirror'
): (() => Promise<void>) | null {
  const transport = pane && transports.get(pane.id)
  const ptyId = transport?.isConnected() ? transport.getPtyId() : null
  const open =
    mode === 'keyboard'
      ? window.api?.ui?.openTerminalKeyboardCompanion
      : window.api?.ui?.openTerminalMirror
  if (
    !pane ||
    !ptyId ||
    !open ||
    transport?.getRuntimeEnvironmentId?.() ||
    transport?.getConnectionId?.() ||
    window.api?.platform?.get().platform !== 'linux'
  ) {
    return null
  }
  const paneKey = makePaneKey(tabId, pane.leafId)
  return async () => {
    if (!(await open(paneKey, ptyId).catch(() => false))) {
      toast.error(
        mode === 'keyboard'
          ? translate(
              'components.terminalPane.keyboardCompanionUnavailable',
              'The keyboard companion needs an already attached, supported local terminal.'
            )
          : translate(
              'components.terminalPane.liveViewUnavailable',
              'The read-only live view needs a supported local terminal and no other open live view.'
            )
      )
    }
  }
}

export function terminalViewActions(
  tabId: string,
  pane: ManagedPane | null,
  transports: ReadonlyMap<number, PtyTransport>
) {
  return {
    onOpenTerminalMirror: mirrorAction(tabId, pane, transports),
    onOpenTerminalKeyboardCompanion: mirrorAction(tabId, pane, transports, 'keyboard')
  }
}
