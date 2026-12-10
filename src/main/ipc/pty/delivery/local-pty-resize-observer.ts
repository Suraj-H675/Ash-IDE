import type { IPtyProvider } from '../../../providers/pty-provider-contract'
import { notifyRuntimeListeners } from '../../../runtime/events/runtime-listener-delivery'
import { addListenerToMap } from '../../../runtime/terminal/layout/terminal-listener-map'
import { getLocalPtyProvider } from '../provider/registry'

const listenersByPty = new Map<string, Set<() => void>>()

/** Read-only invalidation, not a grid claim or another PTY resize path. */
export function observeAcceptedLocalPtyResize(ptyId: string, listener: () => void): () => void {
  return addListenerToMap(listenersByPty, ptyId, listener)
}

export function publishAcceptedLocalPtyResize(ptyId: string, provider: IPtyProvider): void {
  const listeners = listenersByPty.get(ptyId)
  if (listeners && provider === getLocalPtyProvider()) {
    notifyRuntimeListeners(listeners, (listener) => listener(), 'local PTY resize')
  }
}
