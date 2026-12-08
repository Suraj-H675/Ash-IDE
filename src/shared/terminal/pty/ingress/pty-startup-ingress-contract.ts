import type { PtyOwnerBackend } from '../lifecycle/pty-owner-backend'
import type { PtyStartupIngressIntent } from './pty-startup-ingress-intent'
import type { TerminalOscColorQueryReplyColors } from '../../protocol/queries/terminal-osc-color-reply'

export type PtyIngressEmission = {
  data: string
  rawStartSeq: number
  rawEndSeq: number
  transformed: boolean
}

export type PtyStartupIngressOptions = {
  intent?: PtyStartupIngressIntent
  ownerBackend?: PtyOwnerBackend
  /** Host-wide viewer colours, read per query so a theme change reaches a long-lived pane.
   *  Defaults to this process's pushed colours. */
  resolveHostColors?: () => TerminalOscColorQueryReplyColors | null
  write: (data: string) => void
  onEmission: (emission: PtyIngressEmission) => void
}

export type PtyIngressSourceSpan = {
  data: string
  rawStartSeq: number
  rawEndSeq: number
}

export type PtyStartupIngressOperation =
  | { kind: 'data'; chunk: PtyIngressSourceSpan }
  | { kind: 'close-query' }
  | { kind: 'snapshot' }
  | { kind: 'teardown'; afterClose?: () => void }
  | { kind: 'expire' }
  | { kind: 'release-echo' }
  | { kind: 'release-query' }

/**
 * A subscriber can synchronously request exit and then throw from the current read.
 * Never replay that partially delivered read. Its queued close still owns physical
 * cleanup; parsing and reporting the first exception are otherwise unchanged.
 */
export function drainPtyIngressOperations(
  queue: PtyStartupIngressOperation[],
  apply: (operation: PtyStartupIngressOperation) => void
): void {
  let next: PtyStartupIngressOperation | undefined
  try {
    while ((next = queue.shift())) {
      apply(next)
    }
  } catch (error) {
    if (queue.some((operation) => operation.kind === 'teardown')) {
      while ((next = queue.shift())) {
        if (next.kind !== 'teardown') {
          continue
        }
        try {
          apply(next)
        } catch {
          // Propagate the original delivery failure. Do not log terminal data from a secondary exception.
          console.warn(
            '[pty] An ingress teardown callback also failed after output delivery failed.'
          )
        }
      }
    }
    throw error
  }
}

/** A held-output reader and an exit observer can both throw during the same physical close. */
export function finishPtyIngressTeardown(flushHeldOutput: () => void, close: () => void): void {
  try {
    flushHeldOutput()
  } catch (firstError) {
    try {
      close()
    } catch {
      // Do not log terminal data or replace the reader's original exception.
      console.warn('[pty] Exit notification also failed while flushing final output.')
    }
    throw firstError
  }
  close()
}

export function slicePtyIngressSourceSpan(
  span: PtyIngressSourceSpan,
  start: number,
  end = span.data.length
): PtyIngressSourceSpan {
  return {
    data: span.data.slice(start, end),
    rawStartSeq: span.rawStartSeq + start,
    rawEndSeq: span.rawStartSeq + end
  }
}

export function combinePtyIngressSourceSpans(
  first: PtyIngressSourceSpan | null,
  second: PtyIngressSourceSpan
): PtyIngressSourceSpan {
  if (!first) {
    return second
  }
  return {
    data: first.data + second.data,
    rawStartSeq: first.rawStartSeq,
    rawEndSeq: second.rawEndSeq
  }
}
