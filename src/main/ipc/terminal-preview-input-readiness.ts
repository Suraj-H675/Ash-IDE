import { randomUUID } from 'node:crypto'
import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type { TerminalPreviewPaintResult } from '../../shared/terminal/replay/terminal-preview'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { dispatchDesktopHumanInput } from './pty/ipc/desktop-human-input'
import {
  TERMINAL_INPUT_CHUNK_MAX_BYTES,
  TERMINAL_INPUT_MAX_BYTES
} from '../../shared/terminal/input/terminal-input'
import type { DesktopInputEndpoint } from '../providers/pty-provider-contract'
import { writeRefused } from '../../shared/terminal/pty/lifecycle/pty-write-settlement'
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START
} from '../../shared/terminal/input/terminal-bracketed-paste-text'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host'
import { ptyIncarnationById, ptyOwnership } from './pty/provider/ownership-state'
import { tryGetProviderForPty } from './pty/provider/registry'

export function bindLocalPreviewInput(
  event: IpcMainInvokeEvent,
  ptyId: string,
  continuation?: symbol
) {
  const { sender, senderFrame: frame } = event
  if (!frame || frame.detached || frame !== sender.mainFrame) {
    return undefined
  }
  const provider = tryGetProviderForPty(ptyId)
  const incarnation = ptyIncarnationById.get(ptyId)
  const endpoint = provider?.captureDesktopInputEpoch?.(ptyId, incarnation)
  return new LocalPreviewInputReadiness(
    sender,
    frame,
    () =>
      ptyOwnership.get(ptyId) === LOCAL_EXECUTION_HOST_ID &&
      ptyIncarnationById.get(ptyId) === incarnation &&
      tryGetProviderForPty(ptyId) === provider &&
      endpoint?.isCurrent() === true,
    continuation ?? Symbol('local-preview-continuation'),
    endpoint?.legacy ? TERMINAL_INPUT_CHUNK_MAX_BYTES : TERMINAL_INPUT_MAX_BYTES
  )
}

/** Proof of a painted snapshot is private to one registered local preview document and stream. */
export class LocalPreviewInputReadiness {
  readonly generation = randomUUID()
  private state: 'paused' | 'awaiting-paint' | 'catch-up' | 'ready' = 'paused'
  private offeredSequence: number | undefined

  constructor(
    private readonly contents: WebContents,
    private readonly frame: WebFrameMain,
    private readonly isTerminalCurrent: () => boolean,
    readonly continuation: symbol,
    private readonly pasteMaxBytes: number
  ) {}

  resumeRendering(frame: WebFrameMain | null, previousGeneration: unknown): symbol | undefined {
    return this.matches(frame, previousGeneration) && this.isTerminalCurrent()
      ? this.continuation
      : undefined
  }

  get needsFreshCapture(): boolean {
    return this.state === 'catch-up'
  }

  offerPaint(coveredSequence: number | undefined) {
    const canAcknowledge = coveredSequence !== undefined && this.isTerminalCurrent()
    this.state = canAcknowledge ? 'awaiting-paint' : 'paused'
    this.offeredSequence = canAcknowledge ? coveredSequence : undefined
    return { generation: this.generation, canAcknowledge, pasteMaxBytes: this.pasteMaxBytes }
  }

  matches(frame: WebFrameMain | null, generation: unknown): boolean {
    return (
      !this.contents.isDestroyed() &&
      !!frame &&
      !frame.detached &&
      frame === this.frame &&
      frame === this.contents.mainFrame &&
      generation === this.generation
    )
  }

  acknowledge(
    frame: WebFrameMain | null,
    generation: unknown,
    currentSequence: number
  ): TerminalPreviewPaintResult {
    if (
      this.state !== 'awaiting-paint' ||
      !this.matches(frame, generation) ||
      !this.isTerminalCurrent()
    ) {
      return false
    }
    // Output accepted since capture may still be in Main's batch or xterm's write queue. A
    // first paint cannot prove those bytes, so offer a new capture, never a steady-state gate.
    if (this.offeredSequence !== currentSequence) {
      this.state = 'catch-up'
      return 'refresh'
    }
    this.state = 'ready'
    return true
  }

  mayWrite(frame: WebFrameMain | null, generation: unknown): boolean {
    return this.state === 'ready' && this.matches(frame, generation) && this.isTerminalCurrent()
  }

  pause(): void {
    this.state = 'paused'
  }
}

/** Only a complete, inert-interior bracketed frame can cross a rendering-only pause. */
function isCompletePreviewPaste(data: string): boolean {
  if (!data.startsWith(BRACKETED_PASTE_START) || !data.endsWith(BRACKETED_PASTE_END)) {
    return false
  }
  return (
    data.indexOf('\x1b', BRACKETED_PASTE_START.length) === data.length - BRACKETED_PASTE_END.length
  )
}

/** Queued or still-preflighting pastes may not start after pause. A started one retains only its original fence. */
function admitFramedPreviewPaste(
  endpoint: DesktopInputEndpoint,
  mayStart: () => boolean
): DesktopInputEndpoint {
  if (endpoint.legacy) {
    return { ...endpoint, isCurrent: () => endpoint.isCurrent() && mayStart() }
  }
  let started = false
  const isCurrent = () => endpoint.isCurrent() && (started || mayStart())
  return {
    ...endpoint,
    isCurrent,
    settle(data) {
      if (!isCurrent()) {
        return writeRefused('provider_unavailable')
      }
      started = true
      return endpoint.settle(data)
    }
  }
}

export function dispatchTerminalPreviewInput(
  runtime: OrcaRuntimeService,
  event: IpcMainInvokeEvent,
  ptyId: string,
  data: string,
  generation: unknown,
  current: () => LocalPreviewInputReadiness | undefined
): Promise<boolean> {
  const input = current()
  const mayStart = () =>
    current() === input && input?.mayWrite(event.senderFrame, generation) === true
  if (input && !mayStart()) {
    return Promise.resolve(false)
  }
  const framedPaste = !!input && isCompletePreviewPaste(data)
  return Promise.resolve(
    dispatchDesktopHumanInput(
      event,
      ptyId,
      data,
      (endpoint) =>
        runtime.writeTerminalPreviewInput(
          ptyId,
          data,
          framedPaste && endpoint ? admitFramedPreviewPaste(endpoint, mayStart) : endpoint
        ),
      framedPaste ? () => current()?.continuation === input.continuation : mayStart
    )
  )
}
