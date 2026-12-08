import type { Socket } from 'node:net'
import type { DaemonClientConnections } from './daemon-client-connections'

function isOpen(socket: Socket | undefined): socket is Socket {
  return Boolean(socket && !socket.destroyed && !socket.readableEnded && !socket.writableEnded)
}

/** Daemon-local witnesses to the two sockets that actually issued an attachment. */
export function captureSnapshotPair(
  connections: DaemonClientConnections,
  clientId: string,
  requestSocket: Socket | undefined
) {
  const client = connections.get(clientId)
  if (!requestSocket || client?.controlSocket !== requestSocket || !client.streamSocket) {
    return null
  }
  const control = new WeakRef(requestSocket)
  const stream = new WeakRef(client.streamSocket)
  const isCurrent = () => {
    const current = connections.get(clientId)
    const issuedControl = control.deref()
    const issuedStream = stream.deref()
    return (
      isOpen(issuedControl) &&
      isOpen(issuedStream) &&
      current?.authenticatedPairEstablished === true &&
      current.controlSocket === issuedControl &&
      current.streamSocket === issuedStream
    )
  }
  return isCurrent()
    ? { isCurrent, ownsControl: (socket: Socket) => control.deref() === socket }
    : null
}

export type SnapshotPair = NonNullable<ReturnType<typeof captureSnapshotPair>>
