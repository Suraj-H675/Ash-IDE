import type { ManagedPane } from '@/lib/pane-manager/pane-manager'
import type { PtyTransport } from './pty-transport-types'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'

export function mirrorAction(
  tabId: string,
  pane: ManagedPane | null,
  transports: ReadonlyMap<number, PtyTransport>
): (() => Promise<void>) | null {
  const transport = pane && transports.get(pane.id)
  const ptyId = transport?.isConnected() ? transport.getPtyId() : null
  const open = window.api?.ui?.openTerminalMirror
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
        translate(
          'components.terminalPane.liveViewUnavailable',
          'The read-only live view needs a supported local terminal and no other open live view.'
        )
      )
    }
  }
}
