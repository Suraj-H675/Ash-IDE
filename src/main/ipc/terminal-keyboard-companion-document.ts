import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type { TerminalCompanionFrame } from '../../shared/terminal/replay/terminal-keyboard-companion'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { PtyKeyboardCompanion } from '../providers/pty-provider-contract'
import { ptySizes } from './pty/delivery/visibility-state'
import { observeAcceptedLocalPtyResize } from './pty/delivery/local-pty-resize-observer'
import {
  dispatchDesktopHumanInput,
  takeDesktopCompanionLease,
  type DesktopCompanionLease
} from './pty/ipc/desktop-human-input'
import {
  sameGrid,
  trackCompanionStartupGrid,
  type Grid
} from './terminal-keyboard-companion-startup-grid'
import { bindCompanionRenderer } from './terminal-keyboard-companion-renderer'

const SAMPLE_DELAY_MS = 75
const CONTROL_PAINT_TIMEOUT_MS = 2_000

export type CompanionDocument = NonNullable<ReturnType<typeof startCompanionDocument>>

export function startCompanionDocument(
  runtime: OrcaRuntimeService,
  contents: WebContents,
  frame: WebFrameMain,
  url: string,
  source: { ptyId: string; signal: AbortSignal },
  currentSource: () => boolean,
  grant: PtyKeyboardCompanion,
  onDispose: () => void,
  earlyResize?: Grid
) {
  const { lifetime, currentDocument, matches, send } = bindCompanionRenderer(
    contents,
    frame,
    url,
    () => dispose()
  )
  const cleanups = [lifetime.dispose]
  let closed = false
  let lease: DesktopCompanionLease | null = null
  const grid = trackCompanionStartupGrid(grant.firstFrame)
  let controlAttempt = 0
  let taking = false
  let requestInFlight = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let paintTimer: ReturnType<typeof setTimeout> | undefined
  let paintDeadline = Infinity
  let dirty = false
  let awaiting: { id: number; frame: TerminalCompanionFrame; refresh?: Grid } | undefined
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
  const show = (value: TerminalCompanionFrame) => {
    const pending = { id: ++nextId, frame: value, refresh: grid.pending }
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
    send({ type: 'frame', id: pending.id, frame: value })
  }
  const beginGridRefresh = (size: Grid) => {
    failedSamples = 0
    controlAttempt++
    if (grid.refresh(size)) {
      send({ type: 'control', state: 'refreshing-grid' })
    }
  }
  const sample = async () => {
    timer = undefined
    dirty = false
    requestInFlight = true
    const requestedGrid = grid.pending
    const value = await grant.read()
    requestInFlight = false
    if (closed) {
      return
    }
    if (!currentSource() || (value && grid.fixed && !sameGrid(value, grid.size))) {
      return unavailable()
    }
    if (requestedGrid !== grid.pending) {
      invalidate()
      return
    }
    if (!value || (requestedGrid && !sameGrid(value, requestedGrid))) {
      // The parser or daemon resize can lag. Bound retries; never paint the old grid as current.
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
    if (!grid.pending && !sameGrid(value, grid.size)) {
      beginGridRefresh(value)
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
  const changedGrid = (size?: Grid) => {
    if (size && sameGrid(size, grid.pending ?? grid.size)) {
      return
    }
    if (size && grid.fixed) {
      return unavailable()
    }
    if (size) {
      beginGridRefresh(size)
    } else if (lease) {
      release()
    }
    invalidate()
  }
  const document = {
    dispose,
    matches,
    painted(id: number) {
      if (awaiting?.id === id) {
        if (performance.now() >= paintDeadline) {
          lease?.release()
        }
        clearPaintTimeout()
        const painted = awaiting
        awaiting = undefined
        const result = grid.painted(painted.frame, painted.refresh)
        if (result !== 'stale') {
          rendered = painted.frame
        }
        if (result === 'refreshed') {
          send({ type: 'control', state: 'viewing' })
        }
        if (dirty) {
          invalidate()
        }
      }
    },
    async take() {
      if (taking || lease || grid.pending || !ownsInput() || !rendered?.keyboard || awaiting) {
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
      if (!ownsInput() || attempt !== controlAttempt || lease || rendered !== painted || awaiting) {
        return false
      }
      if (latest && !sameGrid(latest, grid.size)) {
        changedGrid(latest)
        return false
      }
      if (
        !latest?.keyboard ||
        latest.sequence !== painted.sequence ||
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
        grid.lock()
        send({ type: 'control', state: 'controlling' })
      }
      return !!lease
    },
    release,
    async key(data: string, event: IpcMainInvokeEvent) {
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
      isCurrent: () =>
        !closed && currentDocument() && currentSource() && !grid.pending && !!rendered,
      reportCursorPosition: grant.reportCursorPosition
    }),
    runtime.subscribeToTerminalData(source.ptyId, () => invalidate()),
    runtime.subscribeToTerminalResize(source.ptyId, changedGrid),
    observeAcceptedLocalPtyResize(source.ptyId, () => changedGrid(ptySizes.get(source.ptyId))),
    runtime.subscribeToPtyExit(source.ptyId, unavailable)
  )
  if (earlyResize) {
    beginGridRefresh(earlyResize)
    invalidate()
  } else {
    show(grant.firstFrame)
  }
  return closed ? null : document
}
