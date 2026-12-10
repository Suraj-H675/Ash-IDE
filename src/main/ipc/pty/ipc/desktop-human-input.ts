import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host'
import {
  isTerminalInputTooLarge,
  TERMINAL_INPUT_CHUNK_MAX_BYTES,
  TERMINAL_INPUT_MAX_BYTES
} from '../../../../shared/terminal/input/terminal-input'
import type { DesktopInputEndpoint } from '../../../providers/pty-provider-contract'
import { abortWhenRendererGone } from '../../renderer-lifetime-abort'
import { ptyIncarnationById, ptyOwnership } from '../provider/ownership-state'
import { resolvePtyExecutionHost, tryGetProviderForPty } from '../provider/registry'

type Write = (endpoint?: DesktopInputEndpoint) => boolean | Promise<boolean>
type WaitingWrite = { start(): void; codeUnits: number }
type Lane = { waiting: WaitingWrite[]; waitingCodeUnits: number }

// At most one accepted paste plus a bounded backlog. No PTY can block another one's input.
const MAX_WAITING_WRITES = 64
const MAX_WAITING_CODE_UNITS = TERMINAL_INPUT_MAX_BYTES
const lanes = new Map<string, Lane>()

/** Serialize only the existing local desktop human writers; no process, renderer or transport acquisition. */
export function dispatchDesktopHumanInput(
  event: IpcMainEvent | IpcMainInvokeEvent,
  id: string,
  data: string,
  write: Write,
  viewIsCurrent: () => boolean = () => true
): boolean | Promise<boolean> {
  const owner = ptyOwnership.get(id)
  if ((owner ?? resolvePtyExecutionHost(id)) !== LOCAL_EXECUTION_HOST_ID) {
    // Do not offer a second route around a write already serialized on this PTY.
    return lanes.has(id) ? false : write()
  }
  const provider = owner && tryGetProviderForPty(id)
  if (!provider?.captureDesktopInputEpoch) {
    // A local provider without an exact capture cannot fall back to a bare PTY ID.
    return false
  }

  const incarnation = ptyIncarnationById.get(id)
  const { sender, senderFrame } = event
  if (!senderFrame || senderFrame !== sender.mainFrame || senderFrame.detached) {
    return false
  }
  const endpoint = provider.captureDesktopInputEpoch(id, incarnation)
  if (!endpoint || data.length > TERMINAL_INPUT_MAX_BYTES || !viewIsCurrent()) {
    return false
  }
  if (
    endpoint.legacy &&
    (lanes.has(id) || isTerminalInputTooLarge(data, TERMINAL_INPUT_CHUNK_MAX_BYTES))
  ) {
    return false
  }
  const lifetime = abortWhenRendererGone(sender)
  const isCurrent = () =>
    !lifetime.signal.aborted &&
    !sender.isDestroyed() &&
    sender.mainFrame === senderFrame &&
    !senderFrame.detached &&
    viewIsCurrent() &&
    ptyOwnership.get(id) === LOCAL_EXECUTION_HOST_ID &&
    ptyIncarnationById.get(id) === incarnation &&
    tryGetProviderForPty(id) === provider &&
    endpoint.isCurrent()
  const currentEndpoint = { ...endpoint, isCurrent }
  if (currentEndpoint.legacy) {
    // No queued or deferred legacy continuation; neither desktop path waits before its raw handoff.
    try {
      const result = isCurrent() && write(currentEndpoint)
      if (typeof result !== 'boolean') {
        return result.finally(lifetime.dispose)
      }
      lifetime.dispose()
      return result
    } catch (error) {
      lifetime.dispose()
      throw error
    }
  }

  const lane = lanes.get(id)
  if (!lane) {
    const fresh = { waiting: [], waitingCodeUnits: 0 }
    lanes.set(id, fresh)
    return runInLane(id, fresh, write, currentEndpoint, lifetime.dispose)
  }
  if (
    lane.waiting.length >= MAX_WAITING_WRITES ||
    lane.waitingCodeUnits + data.length > MAX_WAITING_CODE_UNITS
  ) {
    lifetime.dispose()
    return false
  }
  return new Promise<boolean>((resolve, reject) => {
    const codeUnits = data.length
    const queued = {
      codeUnits,
      start() {
        lifetime.signal.removeEventListener('abort', cancel)
        try {
          resolve(runInLane(id, lane, write, currentEndpoint, lifetime.dispose))
        } catch (error) {
          reject(error)
        }
      }
    }
    const cancel = () => {
      const index = lane.waiting.indexOf(queued)
      if (index !== -1) {
        lane.waiting.splice(index, 1)
        lane.waitingCodeUnits -= codeUnits
        lifetime.dispose()
        resolve(false)
      }
    }
    lane.waiting.push(queued)
    lane.waitingCodeUnits += codeUnits
    lifetime.signal.addEventListener('abort', cancel, { once: true })
  })
}

function runInLane(
  id: string,
  lane: Lane,
  write: Write,
  endpoint: DesktopInputEndpoint,
  dispose: () => void
): boolean | Promise<boolean> {
  const finish = () => {
    dispose()
    const next = lane.waiting.shift()
    if (next) {
      lane.waitingCodeUnits -= next.codeUnits
      queueMicrotask(next.start)
    } else {
      lanes.delete(id)
    }
  }
  try {
    const result = endpoint.isCurrent() && write(endpoint)
    if (typeof result !== 'boolean') {
      return result.finally(finish)
    }
    finish()
    return result
  } catch (error) {
    finish()
    throw error
  }
}
