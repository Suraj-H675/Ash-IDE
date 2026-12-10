import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type {
  TerminalCompanionEvent,
  TerminalCompanionFrame
} from '../../shared/terminal/replay/terminal-keyboard-companion'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { PtyKeyboardCompanion } from '../providers/pty-provider-contract'
import { ptySizes } from './pty/delivery/visibility-state'
import { observeAcceptedLocalPtyResize } from './pty/delivery/local-pty-resize-observer'
import { abortWhenRendererGone } from './renderer-lifetime-abort'
import {
  dispatchDesktopHumanInput,
  takeDesktopCompanionLease,
  type DesktopCompanionLease
} from './pty/ipc/desktop-human-input'

const SAMPLE_DELAY_MS = 75
const CONTROL_PAINT_TIMEOUT_MS = 2_000

export type CompanionDocument = {
  matches(event: IpcMainInvokeEvent): boolean
  painted(id: number): void
  take(): Promise<boolean>
  release(): void
  key(data: string, event: IpcMainInvokeEvent): Promise<boolean>
  dispose(): void
}

export function startCompanionDocument(
  runtime: OrcaRuntimeService,
  contents: WebContents,
  frame: WebFrameMain,
  url: string,
  source: { ptyId: string; signal: AbortSignal },
  currentSource: () => boolean,
  grant: PtyKeyboardCompanion,
  onDispose: () => void
): CompanionDocument | null {
  const lifetime = abortWhenRendererGone(contents)
  const currentDocument = () =>
    !lifetime.signal.aborted &&
    !contents.isDestroyed() &&
    !frame.detached &&
    contents.mainFrame === frame &&
    frame.url === url
  const matches = (event: IpcMainInvokeEvent) =>
    currentDocument() && event.sender === contents && event.senderFrame === frame
  const send = (result: TerminalCompanionEvent) => {
    if (currentDocument()) {
      try {
        frame.send('keyboardCompanion:update', result)
      } catch {
        dispose()
      }
    }
  }
  const cleanups = [lifetime.dispose]
  let closed = false
  let lease: DesktopCompanionLease | null = null
  let controlAttempt = 0
  let taking = false
  let requestInFlight = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let paintTimer: ReturnType<typeof setTimeout> | undefined
  let paintDeadline = Infinity
  let dirty = false
  let awaiting: { id: number; frame: TerminalCompanionFrame } | undefined
  let rendered: TerminalCompanionFrame | undefined
  let nextId = 0
  let failedSamples = 0
  let lastConflict = -Infinity
  const ownsInput = () =>
    !closed &&
    currentDocument() &&
    currentSource() &&
    runtime.getDriver(source.ptyId).kind !== 'mobile'
  const clearPaintTimeout = () => {
    clearTimeout(paintTimer)
    paintTimer = undefined
    paintDeadline = Infinity
  }
  const onLeaseRelease = (authority: DesktopCompanionLease, state: 'releasing' | 'viewing') => {
    if (lease !== authority) {
      return
    }
    clearPaintTimeout()
    if (state === 'viewing') {
      lease = null
    }
    if (!closed) {
      send({ type: 'control', state })
    }
  }
  const release = () => {
    controlAttempt++
    lease?.release()
  }
  const dispose = () => {
    if (closed) {
      return
    }
    closed = true
    lease?.release()
    lease = null
    clearTimeout(timer)
    clearPaintTimeout()
    onDispose()
    for (const cleanup of cleanups.splice(0)) {
      cleanup()
    }
  }
  const unavailable = () => {
    dispose()
    send({ type: 'control', state: 'unavailable' })
  }
  const fixedGrid = (value: Pick<TerminalCompanionFrame, 'cols' | 'rows'>) =>
    value.cols === grant.firstFrame.cols && value.rows === grant.firstFrame.rows
  const show = (value: TerminalCompanionFrame) => {
    const pending = { id: ++nextId, frame: value }
    awaiting = pending
    const authority = lease
    if (authority?.current()) {
      // A missing paint must not hold the keyboard indefinitely. Expire only
      // the authority; keep the outstanding frame for visual backpressure.
      paintDeadline = performance.now() + CONTROL_PAINT_TIMEOUT_MS
      paintTimer = setTimeout(() => {
        if (awaiting === pending && lease === authority) {
          authority.release()
        }
      }, CONTROL_PAINT_TIMEOUT_MS)
    } else {
      authority?.release()
    }
    send({ type: 'frame', ...pending })
  }
  const sample = async () => {
    timer = undefined
    dirty = false
    requestInFlight = true
    const value = await grant.read()
    requestInFlight = false
    if (closed) {
      return
    }
    if (!currentSource() || (value && !fixedGrid(value))) {
      unavailable()
      return
    }
    if (!value) {
      // A moved parser cursor may interrupt a sample. Bound retries without idle polling.
      if (++failedSamples === 3) {
        unavailable()
      } else {
        invalidate(true)
      }
      return
    }
    failedSamples = 0
    if (rendered && value.sequence < rendered.sequence) {
      unavailable()
      return
    }
    if (!value.keyboard && lease) {
      release()
    }
    if (awaiting) {
      // A contender can verify the original grant even while B has a paint outstanding.
      dirty = true
      return
    }
    show(value)
  }
  const invalidate = (verifyOnly = false) => {
    dirty = true
    if (!closed && !timer && !requestInFlight && (!awaiting || verifyOnly)) {
      timer = setTimeout(() => void sample(), SAMPLE_DELAY_MS)
    }
  }
  const revalidateContendedLease = () => {
    if (performance.now() - lastConflict >= 250) {
      lastConflict = performance.now()
      invalidate(true)
    }
  }
  const changedGrid = (size?: Pick<TerminalCompanionFrame, 'cols' | 'rows'>) => {
    if (size && fixedGrid(size)) {
      return
    }
    // B never negotiates resize or writes while a new grid is being sampled.
    if (lease) {
      release()
    }
    invalidate()
  }
  const document: CompanionDocument = {
    dispose,
    matches,
    painted(id) {
      if (awaiting?.id === id) {
        if (performance.now() >= paintDeadline) {
          lease?.release()
        }
        clearPaintTimeout()
        rendered = awaiting.frame
        awaiting = undefined
        if (dirty) {
          invalidate()
        }
      }
    },
    async take() {
      if (taking || lease || !ownsInput() || !rendered?.keyboard || awaiting) {
        return false
      }
      const painted = rendered
      const keyboard = rendered.keyboard
      const attempt = ++controlAttempt
      // Confirm the original grant and the currently painted encoding before taking the floor.
      taking = true
      const latest = await grant.read().finally(() => {
        taking = false
      })
      if (
        !ownsInput() ||
        attempt !== controlAttempt ||
        lease ||
        rendered !== painted ||
        awaiting ||
        !latest?.keyboard ||
        latest.sequence !== painted.sequence ||
        !fixedGrid(latest) ||
        latest.keyboard.applicationCursor !== keyboard.applicationCursor ||
        latest.keyboard.applicationKeypad !== keyboard.applicationKeypad
      ) {
        return false
      }
      lease = takeDesktopCompanionLease(
        source.ptyId,
        ownsInput,
        revalidateContendedLease,
        onLeaseRelease
      )
      if (lease) {
        send({ type: 'control', state: 'controlling' })
      }
      return !!lease
    },
    release,
    async key(data, event) {
      const authority = lease
      const painted = rendered
      if (!authority?.current()) {
        authority?.release()
        return false
      }
      if (!painted?.keyboard || awaiting) {
        return false
      }
      const accepted = await dispatchDesktopHumanInput(
        event,
        source.ptyId,
        data,
        (endpoint) =>
          endpoint?.isCurrent() && !endpoint.legacy ? grant.write(painted, data) : false,
        () => ownsInput() && rendered === painted && !awaiting,
        authority
      )
      if (!accepted && lease === authority) {
        release()
        invalidate()
      }
      return accepted
    }
  }
  lifetime.signal.addEventListener('abort', dispose, { once: true })
  source.signal.addEventListener('abort', unavailable, { once: true })
  cleanups.push(
    () => lifetime.signal.removeEventListener('abort', dispose),
    () => source.signal.removeEventListener('abort', unavailable),
    grant.onEndpointLost(unavailable),
    runtime.registerPassiveTerminalMirror(source.ptyId, {
      isCurrent: () => !closed && currentDocument() && currentSource() && !!rendered,
      reportCursorPosition: grant.reportCursorPosition
    }),
    runtime.subscribeToTerminalData(source.ptyId, () => invalidate()),
    runtime.subscribeToTerminalResize(source.ptyId, changedGrid),
    observeAcceptedLocalPtyResize(source.ptyId, () => changedGrid(ptySizes.get(source.ptyId))),
    runtime.subscribeToPtyExit(source.ptyId, unavailable)
  )
  show(grant.firstFrame)
  return closed ? null : document
}
