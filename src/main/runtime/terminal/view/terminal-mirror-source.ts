import { parsePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import { OrcaRuntimeWithResolveTerminalPane } from '../recovery/resolve-terminal-pane'

export abstract class OrcaRuntimeWithCaptureLocalTerminalMirrorSource extends OrcaRuntimeWithResolveTerminalPane {
  captureLocalTerminalMirrorSource(paneKey: string, expectedPtyId: string) {
    const pty = this.getPtyRecordForPaneKey(paneKey)
    const parsed = parsePaneKey(paneKey)
    if (
      !parsed ||
      !pty?.connected ||
      pty.ptyId !== expectedPtyId ||
      (this.leaves.get(this.getLeafKey(parsed.tabId, parsed.leafId))?.ptyId !== expectedPtyId &&
        this.captureTerminalPaneReader()(pty).paneKey !== paneKey) ||
      !pty.incarnationId ||
      pty.connectionId !== null ||
      pty.isWsl ||
      pty.wslDistro
    ) {
      return null
    }
    const { ptyId, incarnationId } = pty
    const generation = this.getPtyLifecycleGeneration(ptyId)
    const signal = this.getPtyLifecycleSignal(ptyId)
    return {
      ptyId,
      incarnationId,
      signal,
      // The pane is only for admission. The mirror does not follow pane moves or replacements.
      isCurrent: () =>
        !signal.aborted &&
        this.ptyLifecycleGenerationById.get(ptyId) === generation &&
        this.ptysById.get(ptyId) === pty &&
        pty.connected &&
        pty.incarnationId === incarnationId
    }
  }
}
