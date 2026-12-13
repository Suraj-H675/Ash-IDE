import type { PtyTransport } from './pty-transport-types'

export type CapturedTerminalDropTarget = {
  paneId: number
  leafId: string
  ptyId: string | null
  bindingGeneration: number | null | undefined
  transport: PtyTransport
}

export function captureTerminalDropTarget(
  pane: { id: number; leafId: string },
  transport: PtyTransport
): CapturedTerminalDropTarget {
  return {
    paneId: pane.id,
    leafId: pane.leafId,
    ptyId: transport.getPtyId(),
    bindingGeneration: transport.getInputBindingGeneration?.(),
    transport
  }
}

export function getCurrentTerminalDropTransport(
  manager: { getPanes: () => readonly { id: number; leafId: string }[] },
  paneTransports: Map<number, PtyTransport>,
  target: CapturedTerminalDropTarget
): PtyTransport | null {
  const liveTransport = paneTransports.get(target.paneId)
  if (
    liveTransport !== target.transport ||
    !liveTransport.isConnected() ||
    liveTransport.getPtyId() !== target.ptyId ||
    target.bindingGeneration === null ||
    liveTransport.getInputBindingGeneration?.() !== target.bindingGeneration
  ) {
    return null
  }
  const paneStillMounted = manager
    .getPanes()
    .some((pane) => pane.id === target.paneId && pane.leafId === target.leafId)
  return paneStillMounted ? liveTransport : null
}
