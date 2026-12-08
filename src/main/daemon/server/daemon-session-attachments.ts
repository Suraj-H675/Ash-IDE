import type { Socket } from 'node:net'
import type { SnapshotPair } from './daemon-snapshot-pair'
import { performance } from 'node:perf_hooks'
import type { TerminalHost } from '../terminal-host/terminal-host'

export class DaemonSessionAttachments {
  private readonly clientIdBySessionId = new Map<string, string>()
  private readonly tokenBySessionId = new Map<string, symbol>()
  private readonly lastInputAtBySessionId = new Map<string, number>()

  private readonly snapshotOwners = new Map<
    string,
    {
      ownsControl: SnapshotPair['ownsControl']
      incarnationId: string
      reader: NonNullable<ReturnType<TerminalHost['captureBoundSettledSnapshot']>>
    }
  >()

  constructor(private readonly host: TerminalHost) {}

  attach(
    sessionId: string,
    clientId: string,
    token: symbol,
    origin?: { pair: SnapshotPair; incarnationId: string } | null
  ): void {
    this.clientIdBySessionId.set(sessionId, clientId)
    this.tokenBySessionId.set(sessionId, token)
    this.snapshotOwners.delete(sessionId)
    if (origin) {
      const {
        incarnationId,
        pair: { isCurrent, ownsControl }
      } = origin
      const reader = this.host.captureBoundSettledSnapshot(sessionId, {
        token,
        expectedIncarnationId: incarnationId,
        isCurrent: () => this.tokenBySessionId.get(sessionId) === token && isCurrent()
      })
      if (reader) {
        this.snapshotOwners.set(sessionId, { incarnationId, ownsControl, reader })
      }
    }
  }

  /** Returns only a reader captured on the original pair. Looking one up never grants ownership. */
  boundSnapshotReader(sessionId: string, incarnationId: string, requestSocket: Socket) {
    const owner = this.snapshotOwners.get(sessionId)
    return owner &&
      owner.incarnationId === incarnationId &&
      owner.ownsControl(requestSocket) &&
      owner.reader.isCurrent()
      ? owner.reader
      : null
  }

  clientIdForSession(sessionId: string): string | undefined {
    return this.clientIdBySessionId.get(sessionId)
  }

  recordInput(sessionId: string): void {
    this.lastInputAtBySessionId.set(sessionId, performance.now())
  }

  lastInputAt(sessionId: string): number | undefined {
    return this.lastInputAtBySessionId.get(sessionId)
  }

  clearInput(sessionId: string): void {
    this.lastInputAtBySessionId.delete(sessionId)
  }

  release(sessionId: string): void {
    this.clientIdBySessionId.delete(sessionId)
    this.tokenBySessionId.delete(sessionId)
    this.snapshotOwners.delete(sessionId)
    this.lastInputAtBySessionId.delete(sessionId)
  }

  detachSessionForClient(sessionId: string, clientId: string): void {
    if (this.clientIdBySessionId.get(sessionId) !== clientId) {
      return
    }
    const token = this.tokenBySessionId.get(sessionId)
    if (token) {
      this.host.detach(sessionId, token)
    }
    this.clientIdBySessionId.delete(sessionId)
    this.tokenBySessionId.delete(sessionId)
    this.snapshotOwners.delete(sessionId)
  }

  detachClientSessions(clientId: string): void {
    const attachments: { sessionId: string; token: symbol }[] = []
    for (const [sessionId, attachedClientId] of this.clientIdBySessionId) {
      if (attachedClientId !== clientId) {
        continue
      }
      const token = this.tokenBySessionId.get(sessionId)
      if (token) {
        attachments.push({ sessionId, token })
      }
      this.clientIdBySessionId.delete(sessionId)
      this.tokenBySessionId.delete(sessionId)
      this.snapshotOwners.delete(sessionId)
    }
    if (attachments.length > 0) {
      this.host.detachClients(attachments)
    }
  }
}
