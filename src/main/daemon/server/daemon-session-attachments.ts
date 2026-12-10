import type { Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import type { SnapshotPair } from './daemon-snapshot-pair'
import { performance } from 'node:perf_hooks'
import type { TerminalHost } from '../terminal-host/terminal-host'
import type {
  AttachedCompanionKey,
  AttachedCompanionRequest,
  BoundCursorPositionReport,
  DesktopInputWrite
} from '../protocol/daemon-rpc-contract'
import { isPtyIncarnationId } from '../../../shared/terminal/pty/lifecycle/pty-incarnation'
import { isBoundedCompanionFrame } from './daemon-attached-live-screen'
import { TERMINAL_INPUT_CHUNK_MAX_BYTES } from '../../../shared/terminal/input/terminal-input'

export class DaemonSessionAttachments {
  private readonly clientIdBySessionId = new Map<string, string>()
  private readonly tokenBySessionId = new Map<string, symbol>()
  private readonly lastInputAtBySessionId = new Map<string, number>()

  private readonly snapshotOwners = new Map<
    string,
    {
      ownsControl: SnapshotPair['ownsControl']
      pairIsCurrent: SnapshotPair['isCurrent']
      incarnationId: string
      attachmentId: string
      reader: ReturnType<TerminalHost['captureBoundSettledSnapshot']>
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
      this.snapshotOwners.set(sessionId, {
        incarnationId,
        ownsControl,
        pairIsCurrent: isCurrent,
        reader,
        attachmentId: randomUUID()
      })
    }
  }

  /** Returns only a reader captured on the original pair. Looking one up never grants ownership. */
  boundSnapshotReader(sessionId: string, incarnationId: string, requestSocket: Socket) {
    const reader = this.currentAttachedReader(sessionId, incarnationId, requestSocket)
    if (!reader) {
      return null
    }
    const { attachmentId, isCurrent, read, reportCursorPosition } = reader
    return { attachmentId, isCurrent, read, reportCursorPosition }
  }

  private currentAttachedReader(sessionId: string, incarnationId: string, requestSocket: Socket) {
    const owner = this.snapshotOwners.get(sessionId)
    return owner &&
      owner.incarnationId === incarnationId &&
      owner.ownsControl(requestSocket) &&
      owner.reader?.isCurrent()
      ? { ...owner.reader, attachmentId: owner.attachmentId }
      : null
  }

  async readCompanionFrame(payload: AttachedCompanionRequest, socket?: Socket) {
    const reader = this.companionReader(payload, socket)
    const frame = await reader?.readCompanion()
    if (!reader || !frame || !reader.isCurrent() || !isBoundedCompanionFrame(frame)) {
      return null
    }
    return { attachmentId: reader.attachmentId, frame }
  }

  async writeCompanionKey(payload: AttachedCompanionKey, socket?: Socket) {
    const reader =
      typeof payload?.attachmentId === 'string' ? this.companionReader(payload, socket) : null
    const accepted = !!reader && (await reader.writeCompanionKey(payload))
    if (accepted) {
      this.recordInput(payload.sessionId)
    }
    return { accepted }
  }

  private companionReader(payload: AttachedCompanionRequest, socket?: Socket) {
    if (
      !socket ||
      typeof payload?.sessionId !== 'string' ||
      !isPtyIncarnationId(payload.incarnationId)
    ) {
      return null
    }
    const reader = this.currentAttachedReader(payload.sessionId, payload.incarnationId, socket)
    return reader &&
      (payload.attachmentId === undefined || payload.attachmentId === reader.attachmentId)
      ? reader
      : null
  }

  writeDesktopInput(payload: DesktopInputWrite, socket?: Socket): { accepted: boolean } {
    if (
      !socket ||
      typeof payload?.sessionId !== 'string' ||
      !isPtyIncarnationId(payload.incarnationId) ||
      typeof payload.data !== 'string' ||
      payload.data.length > TERMINAL_INPUT_CHUNK_MAX_BYTES ||
      Buffer.byteLength(payload.data, 'utf8') > TERMINAL_INPUT_CHUNK_MAX_BYTES
    ) {
      return { accepted: false }
    }
    const { sessionId, incarnationId } = payload
    const owner = this.snapshotOwners.get(sessionId)
    const token = this.tokenBySessionId.get(sessionId)
    const accepted =
      !!owner &&
      !!token &&
      owner.incarnationId === incarnationId &&
      owner.ownsControl(socket) &&
      owner.pairIsCurrent() &&
      this.host.writeDesktopInput(payload, token)
    if (accepted) {
      this.recordInput(sessionId)
    }
    return { accepted }
  }

  reportCursorPosition(report: BoundCursorPositionReport, requestSocket?: Socket) {
    if (
      !requestSocket ||
      typeof report?.sessionId !== 'string' ||
      !isPtyIncarnationId(report.incarnationId) ||
      typeof report.attachmentId !== 'string'
    ) {
      return { accepted: false }
    }
    const bound = this.boundSnapshotReader(report.sessionId, report.incarnationId, requestSocket)
    return {
      accepted:
        !!bound &&
        bound.attachmentId === report.attachmentId &&
        bound.reportCursorPosition(report.row, report.col)
    }
  }

  /** Only a verified original viewer may be reused; this neither installs nor transfers one. */
  currentViewerForStableRestore(sessionId: string, incarnationId: string, requestSocket: Socket) {
    const reader = this.boundSnapshotReader(sessionId, incarnationId, requestSocket)
    const token = this.tokenBySessionId.get(sessionId)
    return reader && token ? { token, isCurrent: reader.isCurrent } : null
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
