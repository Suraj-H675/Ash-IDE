import { EventEmitter } from 'node:events'
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import { vi, type Mock } from 'vitest'
import type {
  TerminalCompanionEvent,
  TerminalCompanionFrame
} from '../../shared/terminal/replay/terminal-keyboard-companion'

import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { PtyIpcSurface } from './pty/pty-host-bindings'
import { startCompanionDocument } from './terminal-keyboard-companion-document'

export const companionTestPtyId = 'synthetic-companion-pty'
export const companionTestUrl = 'file:///synthetic-companion.html'
export const companionTestScreen: TerminalCompanionFrame = {
  cols: 80,
  rows: 24,
  data: '',
  sequence: 0,
  keyboard: { applicationCursor: true, applicationKeypad: true }
}
export const companionTestTiledScreen = { ...companionTestScreen, cols: 70, rows: 16 }
export const noopUnsubscribe = () => () => {}

export type FakeCompanionWindow = EventEmitter & {
  renderer: ReturnType<typeof contentsFor>
  destroy: Mock<() => void>
  isDestroyed(): boolean
}

export function showCompanionWithResize(
  window: FakeCompanionWindow,
  { cols, rows }: TerminalCompanionFrame,
  resize: (cols: number, rows: number) => void
) {
  window.once('shown-inactive', () => resize(cols, rows))
  window.emit('ready-to-show')
}

export function primaryResize(
  events: ReadonlyMap<string, Parameters<PtyIpcSurface['on']>[1]>,
  opener: IpcMainInvokeEvent
) {
  const event: IpcMainEvent = { ...opener, ports: [], reply: vi.fn(), returnValue: undefined }
  return (cols: number, rows: number) =>
    events.get('pty:resize')!(event, { id: companionTestPtyId, cols, rows })
}

export function contentsFor(id: number) {
  const send = vi.fn<(channel: string, payload: TerminalCompanionEvent) => void>()
  const frame = { detached: false, url: companionTestUrl, send }
  const sender = Object.assign(new EventEmitter(), {
    id,
    mainFrame: frame,
    isDestroyed: () => false,
    send
  }) as unknown as WebContents
  const invokeEvent = {
    sender,
    senderFrame: frame,
    frameId: 0,
    processId: id
  } as unknown as IpcMainInvokeEvent
  return { frame, sender, invokeEvent, send }
}

export function held<T>() {
  let started!: () => void
  let settle!: (value: T) => void
  const began = new Promise<void>((resolve) => {
    started = resolve
  })
  return {
    began,
    capture: () => {
      started()
      return new Promise<T>((resolve) => {
        settle = resolve
      })
    },
    settle: (value: T) => settle?.(value)
  }
}

export function sentFrames(companion: ReturnType<typeof contentsFor>) {
  return companion.send.mock.calls
    .map(([, event]) => event)
    .filter((event) => event.type === 'frame')
}

export function sentControls(companion: ReturnType<typeof contentsFor>) {
  return companion.send.mock.calls
    .map(([, event]) => event)
    .filter((event) => event.type === 'control')
    .map((event) => event.state)
}

export function openCompanion(
  fixture: {
    runtime: OrcaRuntimeService
    write(frame: TerminalCompanionFrame, key: string): Promise<boolean>
  },
  rendererId: number
) {
  const companion = contentsFor(rendererId)
  const source = new AbortController()
  const endpoints = new EventEmitter()
  let connected = true
  const read = vi.fn(async () => companionTestScreen)
  const doc = startCompanionDocument(
    fixture.runtime,
    companion.sender,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: This tested document reads only the frame properties mocked by contentsFor.
    companion.frame as unknown as WebFrameMain,
    companionTestUrl,
    { ptyId: companionTestPtyId, signal: source.signal },
    () => connected,
    {
      firstFrame: companionTestScreen,
      isCurrent: () => connected,
      read,
      write: fixture.write,
      reportCursorPosition: vi.fn(),
      onEndpointLost: (listener) => {
        endpoints.on('disconnect', listener)
        return () => endpoints.off('disconnect', listener)
      }
    },
    vi.fn()
  )!
  doc.painted(sentFrames(companion)[0].id)
  return {
    doc,
    companion,
    read,
    loseEndpoint: () => {
      connected = false
      endpoints.emit('disconnect')
    }
  }
}
