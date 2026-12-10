import { isTerminalInputPaused } from '../../../runtime/terminal/input/terminal-input-admission'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import type { PtyRendererDelivery } from '../session'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import type { DesktopInputEndpoint, IPtyProvider } from '../../../providers/pty-provider-contract'
import { isPtyWriteUnavailableError } from '../../../providers/pty-write-unavailable-error'
import {
  isTerminalInputTooLargeWithDeferredMeasurement,
  iterateTerminalInputChunks
} from '../../../../shared/terminal/input/terminal-input'
import { ptyOwnership } from '../provider/ownership-state'
import { tryGetProviderForPty } from '../provider/registry'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host'
import type { TerminalInputKind } from '../../../../shared/terminal/input/terminal-input-kind'
import { interactiveOutputCharsByPty, lastInputAtByPty } from '../delivery/visibility-state'
import {
  isSettledWrite,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

export function isMainWindowPtyIpcEvent(
  event: IpcMainEvent | IpcMainInvokeEvent,
  mainWindow: PtyRendererDelivery | undefined
): boolean {
  const mainWebContents = mainWindow?.webContents
  return (
    !!mainWindow &&
    !!mainWebContents &&
    event.sender === mainWebContents &&
    !mainWindow.isDestroyed() &&
    !(typeof mainWebContents.isDestroyed === 'function' && mainWebContents.isDestroyed())
  )
}

export type PtyWritePayload = {
  id: string
  data: string
  inputKind: TerminalInputKind
  requireWriteSettlement?: true
  allowUnacknowledgedLegacyWrite?: true
}
export type PtyViewportClaimPayload = { id: string; cols: number; rows: number }

type WriteOptions = { verify?: true; acknowledged?: true; endpoint?: DesktopInputEndpoint }

export function createPtyWriteInput(deps: {
  mainWindow?: PtyRendererDelivery
  runtime?: OrcaRuntimeService
}): {
  writePtyInput: (
    args: PtyWritePayload,
    endpoint?: DesktopInputEndpoint
  ) => boolean | Promise<boolean>
  writePtyInputAccepted: (
    args: PtyWritePayload,
    endpoint?: DesktopInputEndpoint
  ) => boolean | Promise<boolean>
  isPtyWritePayload: (value: unknown) => value is PtyWritePayload
  isPtyViewportClaimPayload: (value: unknown) => value is PtyViewportClaimPayload
  isPtyWriteEventFromMainWindow: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean
} {
  const { mainWindow, runtime } = deps

  const sendPtyWriteUnavailable = (id: string): void => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      (typeof mainWindow.webContents.isDestroyed === 'function' &&
        mainWindow.webContents.isDestroyed())
    ) {
      return
    }
    mainWindow.webContents.send('pty:writeUnavailable', { id })
  }

  const reportUnavailablePtyWrite = (id: string, error: unknown): void => {
    if (isPtyWriteUnavailableError(error)) {
      sendPtyWriteUnavailable(id)
    }
  }

  const writePtyProviderInputWithinLimit = (
    provider: IPtyProvider,
    args: PtyWritePayload,
    options: WriteOptions
  ): boolean | Promise<boolean> => {
    const { id, data } = args
    if (
      options.endpoint?.isCurrent() === false ||
      (runtime && isTerminalInputPaused(runtime, id, 'desktop'))
    ) {
      return false
    }
    noteRendererPtyInput(args)
    const chunks = iterateTerminalInputChunks(data)
    const first = chunks.next()
    if (first.done) {
      return writeChunk(provider, id, data, options)
    }
    const second = chunks.next()
    if (second.done) {
      return writeChunk(provider, id, first.value, options)
    }
    return writePtyProviderInputChunks(provider, id, chunks, first.value, second.value, options)
  }

  const acceptedSettlement = (id: string, settlement: WriteSettlement): boolean => {
    if (settlement.outcome === 'unverifiable') {
      // A lost acknowledgment must not trigger a fallback write of the same bytes.
      throw new Error(`PTY write acknowledgment unavailable: ${settlement.reason}`)
    }
    if (settlement.outcome === 'refused' && settlement.reason === 'endpoint_awaiting_recovery') {
      // Settlement reports what a plain write would have thrown; the pane still needs to remount.
      sendPtyWriteUnavailable(id)
    }
    return settlement.outcome === 'accepted'
  }

  const writeChunk = (
    provider: IPtyProvider,
    id: string,
    data: string,
    options: WriteOptions
  ): boolean | Promise<boolean> => {
    const { endpoint, acknowledged, verify } = options
    if (endpoint?.isCurrent() === false) {
      return false
    }
    if (endpoint?.legacy) {
      return verify ? false : endpoint.write(data)
    }
    if (!verify && !(endpoint && acknowledged)) {
      return endpoint ? endpoint.write(data) : provider.write(id, data) !== false
    }
    const settlement = endpoint ? endpoint.settle(data) : provider.writeWithSettlement(id, data)
    return isSettledWrite(settlement)
      ? acceptedSettlement(id, settlement)
      : settlement.then((settled) => acceptedSettlement(id, settled))
  }

  const failedWrite = (id: string, error: unknown, options: WriteOptions): false => {
    reportUnavailablePtyWrite(id, error)
    if (options.acknowledged && !isPtyWriteUnavailableError(error)) {
      throw error
    }
    return false
  }

  const writePtyProviderInput = (
    provider: IPtyProvider,
    args: PtyWritePayload,
    options: WriteOptions
  ): boolean | Promise<boolean> => {
    const { id, data } = args
    try {
      const tooLarge = isTerminalInputTooLargeWithDeferredMeasurement(data)
      if (typeof tooLarge === 'boolean') {
        return tooLarge ? false : writePtyProviderInputWithinLimit(provider, args, options)
      }
      return tooLarge
        .then((result) => {
          if (result) {
            return false
          }
          return writePtyProviderInputWithinLimit(provider, args, options)
        })
        .catch((error) => {
          return failedWrite(id, error, options)
        })
    } catch (error) {
      return failedWrite(id, error, options)
    }
  }

  const writePtyProviderInputChunks = async (
    provider: IPtyProvider,
    id: string,
    chunks: Iterator<string>,
    firstChunk: string,
    secondChunk: string,
    options: WriteOptions
  ): Promise<boolean> => {
    let wroteChunk = false
    try {
      let chunk: IteratorResult<string> = { done: false, value: firstChunk }
      let nextChunk: IteratorResult<string> = { done: false, value: secondChunk }
      while (!chunk.done) {
        const accepted = writeChunk(provider, id, chunk.value, options)
        if (!(typeof accepted === 'boolean' ? accepted : await accepted)) {
          if (wroteChunk) {
            // An accepted prefix is already in the PTY, so this is not a clean refusal.
            throw new Error('PTY write acknowledgment unavailable: partial_write')
          }
          return false
        }
        wroteChunk = true
        if (!nextChunk.done) {
          // Yield through the check phase for abort/data callbacks without a clamped timer tick per 16 KiB.
          await new Promise((resolve) => setImmediate(resolve))
        }
        chunk = nextChunk
        nextChunk = chunks.next()
      }
      return true
    } catch (error) {
      if (wroteChunk && isPtyWriteUnavailableError(error)) {
        reportUnavailablePtyWrite(id, error)
        return failedWrite(
          id,
          new Error('PTY write acknowledgment unavailable: partial_write'),
          options
        )
      }
      return failedWrite(id, error, options)
    }
  }

  const isPtyWritePayload = (value: unknown): value is PtyWritePayload =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    (value as { id: string }).id.length > 0 &&
    typeof (value as { data?: unknown }).data === 'string'

  const isPtyViewportClaimPayload = (value: unknown): value is PtyViewportClaimPayload =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    (value as { id: string }).id.length > 0 &&
    typeof (value as { cols?: unknown }).cols === 'number' &&
    Number.isFinite((value as { cols: number }).cols) &&
    typeof (value as { rows?: unknown }).rows === 'number' &&
    Number.isFinite((value as { rows: number }).rows) &&
    (value as { cols: number }).cols > 0 &&
    (value as { rows: number }).rows > 0

  const isPtyWriteEventFromMainWindow = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    isMainWindowPtyIpcEvent(event, mainWindow)

  const noteRendererPtyInput = (args: PtyWritePayload): void => {
    lastInputAtByPty.set(args.id, performance.now())
    interactiveOutputCharsByPty.set(args.id, 0)
    runtime?.terminalRunFacts?.recordInput(args.id, args.inputKind, args.data)
    runtime?.noteRemoteDesktopHostInput(args.id, args.inputKind, args.data)
  }

  const writeAndObserveInput = (
    provider: IPtyProvider,
    args: PtyWritePayload,
    options: WriteOptions
  ): boolean | Promise<boolean> => {
    const observe = (accepted: boolean): boolean => {
      if (
        accepted &&
        args.inputKind === 'driving' &&
        ptyOwnership.get(args.id) === LOCAL_EXECUTION_HOST_ID
      ) {
        runtime?.observeClaudeTerminalEvidence?.(args.id, { kind: 'input', data: args.data })
      }
      return accepted
    }
    const result = writePtyProviderInput(provider, args, options)
    return typeof result === 'boolean' ? observe(result) : result.then(observe)
  }

  const writePtyInput = (
    args: PtyWritePayload,
    endpoint?: DesktopInputEndpoint
  ): boolean | Promise<boolean> => {
    const provider = ptyOwnership.has(args.id) ? tryGetProviderForPty(args.id) : undefined
    if (!provider) {
      return false
    }
    try {
      return writeAndObserveInput(provider, args, { endpoint })
    } catch {
      return false
    }
  }

  const writePtyInputAccepted = (
    args: PtyWritePayload,
    endpoint?: DesktopInputEndpoint
  ): boolean | Promise<boolean> => {
    const strict = args.requireWriteSettlement === true
    if (endpoint?.legacy && (strict || args.allowUnacknowledgedLegacyWrite !== true)) {
      return false
    }
    const owner = ptyOwnership.get(args.id)
    const provider = owner ? tryGetProviderForPty(args.id) : undefined
    if (
      !provider ||
      (!endpoint && (strict || owner === LOCAL_EXECUTION_HOST_ID) && !provider.hasPty?.(args.id))
    ) {
      return false
    }
    if (strict) {
      return writeAndObserveInput(provider, args, { verify: true, acknowledged: true, endpoint })
    }
    if (owner !== LOCAL_EXECUTION_HOST_ID) {
      // Choose before touching any transport. A renderer may not retry a false/partial local write.
      return args.allowUnacknowledgedLegacyWrite === true && args.inputKind === 'driving'
        ? writeAndObserveInput(provider, args, { acknowledged: true })
        : false
    }
    return writeAndObserveInput(provider, args, {
      acknowledged: args.inputKind === 'driving' ? true : undefined,
      endpoint
    })
  }

  return {
    writePtyInput,
    writePtyInputAccepted,
    isPtyWritePayload,
    isPtyViewportClaimPayload,
    isPtyWriteEventFromMainWindow
  }
}
