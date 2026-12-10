import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { GlobalSettings } from '../../../../shared/global-settings-types'
import { PtyStartupIngress } from '../../../../shared/terminal/pty/ingress/pty-startup-ingress'
import { makePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import { HeadlessEmulator } from '../../../daemon/emulation/headless-emulator'
import type { PtyDataEvent } from '../../../providers/pty-provider-contract'
import { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { bindProviderListeners } from '../provider/bind-listeners'
import { createPtyIpcSession, type PtyRendererDelivery } from '../session'
import {
  clearRendererLifecycleResetHandlers,
  registerRendererLifecycleResetHandlers
} from './lifecycle-reset'
import {
  _resetHiddenRendererPtyDeliveryGateForTest,
  markHiddenRendererPty,
  shouldDropHiddenRendererPtyData
} from './pty-hidden-delivery-gate'
import { wirePtyIpcSession } from './wire-session'

const provider = vi.hoisted(() => ({
  emit: undefined as ((event: PtyDataEvent) => void) | undefined
}))
vi.mock('../provider/registry', () => ({
  localProvider: {
    onData: (listener: typeof provider.emit) => {
      provider.emit = listener
      return () => {
        provider.emit = undefined
      }
    },
    onExit: () => () => {}
  },
  tryGetProviderForPty: () => undefined
}))

const PTY_ID = 'query-continuity'
const CPR = '\x1b[6n'
// DSR, DA1, private CPR, XTVERSION, an unsupported request and output resembling a reply.
const OTHER_QUERIES_AND_OUTPUT = '\x1b[5n\x1b[c\x1b[?6n\x1b[>q\x1b[99n\x1b[99;99R'
const settings = {
  terminalMainSideEffectAuthority: true,
  terminalHiddenDeliveryGate: true,
  terminalModelQueryAuthority: true
} as GlobalSettings

afterEach(() => {
  clearRendererLifecycleResetHandlers()
  _resetHiddenRendererPtyDeliveryGateForTest()
})

const tabId = 'query-tab'
const leafId = '4ac42075-c0ee-4bdc-9b2e-f50a99e98813'
const paneKey = makePaneKey(tabId, leafId)
const worktreeId = 'query-fixture::/tmp/query-fixture'

function fixture(
  options: {
    policy?: Partial<GlobalSettings>
    rawPreviewInstead?: boolean
  } = {}
) {
  const policy = { ...settings, ...options.policy }
  const runtime = new OrcaRuntimeService({
    getRepo: () => undefined,
    getRepos: () => [],
    getSettings: () => policy
  } as never)
  const modelWrite = vi.fn(() => true)
  const reportCursorPosition = vi.fn()
  runtime.setPtyController({
    write: modelWrite,
    kill: () => true,
    resize: () => true,
    getForegroundProcess: async () => null,
    getSize: () => ({ cols: 80, rows: 24 })
  })
  runtime.registerPty(PTY_ID, worktreeId, null, { tabId, leafId, incarnationId: 'first' })
  const mirrorSource = runtime.captureLocalTerminalMirrorSource(paneKey, PTY_ID)
  if (!mirrorSource) {
    throw new Error('Expected the exact runtime terminal to be available to the passive mirror')
  }
  const windowWrite = vi.fn()
  const presentations: ReturnType<typeof openPrimary>[] = []
  const passiveOutput = vi.fn()
  function openPrimary() {
    const parser = new HeadlessEmulator({ cols: 80, rows: 24, onQueryReply: windowWrite })
    let gone = false
    let painted = Promise.resolve()
    const contents = Object.assign(new EventEmitter(), {
      id: presentations.length + 1,
      isDestroyed: () => gone,
      send: (channel: string, payload: { data: string }) => {
        if (channel === 'pty:data') {
          painted = painted.then(() => parser.write(payload.data, { forwardQueryReplies: true }))
        }
      }
    })
    const window: PtyRendererDelivery = {
      webContents: contents as unknown as PtyRendererDelivery['webContents'],
      isDestroyed: () => gone,
      isFocused: () => !gone,
      isVisible: () => !gone,
      isMinimized: () => false
    }
    registerRendererLifecycleResetHandlers(window.webContents)
    const session = createPtyIpcSession({ mainWindow: window, runtime, getSettings: () => policy })
    wirePtyIpcSession(session)
    session.rendererPtyDispatcherReady = true
    bindProviderListeners(session)
    return {
      session,
      close: () => {
        gone = true
        contents.emit('destroyed')
      },
      settle: () => painted,
      dispose: () => {
        session.clearDispatcherReadyWatchdog()
        parser.dispose()
      }
    }
  }
  let primary = openPrimary()
  presentations.push(primary)
  const registerPassive = () =>
    runtime.registerPassiveTerminalMirror(PTY_ID, {
      isCurrent: mirrorSource.isCurrent,
      reportCursorPosition
    })
  const releasePassive = options.rawPreviewInstead
    ? runtime.registerRawTerminalViewSubscriber(PTY_ID)
    : registerPassive()
  const offData = runtime.subscribeToTerminalData(PTY_ID, passiveOutput)

  const emitNow = (
    data: string,
    provenance?: Pick<PtyDataEvent, 'sequenceChars' | 'transformed'>
  ) => {
    provider.emit?.({ id: PTY_ID, data, ...provenance })
    primary.session.flushPendingData()
  }
  const settle = async () => {
    await Promise.all(presentations.map((presentation) => presentation.settle()))
    await runtime.serializeHiddenOutputRecoveryBuffer(PTY_ID)
  }
  return {
    runtime,
    mirrorSource,
    modelWrite,
    reportCursorPosition,
    registerPassive,
    windowWrite,
    passiveOutput,
    emitNow,
    settle,
    emit: async (
      data: string,
      provenance?: Pick<PtyDataEvent, 'sequenceChars' | 'transformed'>
    ) => {
      emitNow(data, provenance)
      await settle()
    },
    closePrimary: () => primary.close(),
    reopenPrimary: () => {
      primary = openPrimary()
      presentations.push(primary)
    },
    detachMirror: releasePassive,
    replacePty: () => {
      runtime.onPtySpawned(PTY_ID, 'successor')
      runtime.registerPty(PTY_ID, worktreeId, null, { tabId, leafId, incarnationId: 'successor' })
    },
    dispose: () => {
      offData()
      releasePassive()
      for (const presentation of presentations) {
        presentation.dispose()
      }
    }
  }
}

it('answers a real cursor position query exactly once after the visible primary closes with a passive mirror', async () => {
  const f = fixture()
  try {
    await f.emit(`AB${CPR}`)
    expect(f.windowWrite).toHaveBeenCalledExactlyOnceWith('\x1b[1;3R')
    expect(f.modelWrite).not.toHaveBeenCalled()
    f.closePrimary()
    expect(shouldDropHiddenRendererPtyData(PTY_ID, settings)).toBe(false)
    await f.emit(`C${CPR}`)
    expect(f.windowWrite).toHaveBeenCalledTimes(1)
    expect(f.passiveOutput).toHaveBeenLastCalledWith(`C${CPR}`, expect.anything())
    expect(f.reportCursorPosition).toHaveBeenCalledExactlyOnceWith(1, 4)
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('answers only standard CPR from a mixed live chunk, not status, attributes, private queries or echoed output', async () => {
  const f = fixture()
  try {
    const mixed = `\x1b[2;5H${OTHER_QUERIES_AND_OUTPUT}${CPR}`
    await f.emit(mixed)
    expect(f.windowWrite.mock.calls.map(([reply]) => reply)).toEqual([
      '\x1b[0n',
      expect.stringMatching(/c$/),
      '\x1b[?2;5R',
      expect.stringContaining('>|xterm.js('),
      '\x1b[2;5R'
    ])
    expect(f.modelWrite).not.toHaveBeenCalled()
    f.closePrimary()
    await f.emit(mixed)
    expect(f.windowWrite).toHaveBeenCalledTimes(5)
    expect(f.reportCursorPosition).toHaveBeenCalledExactlyOnceWith(2, 5)
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('does not filter non-CPR model replies from the original hidden-delivery route', async () => {
  const f = fixture({ rawPreviewInstead: true })
  try {
    markHiddenRendererPty(PTY_ID)
    expect(shouldDropHiddenRendererPtyData(PTY_ID, settings)).toBe(true)
    await f.emit(`\x1b[5n\x1b[c${CPR}`)
    expect(f.windowWrite).not.toHaveBeenCalled()
    expect(f.modelWrite.mock.calls).toEqual([
      [PTY_ID, '\x1b[0n', 'query-reply'],
      [PTY_ID, expect.stringMatching(/c$/), 'query-reply'],
      [PTY_ID, '\x1b[1;1R', 'query-reply']
    ])
  } finally {
    f.dispose()
  }
})

it('keeps ownership at ingestion across reopen and hands later queries to the new primary exactly once', async () => {
  const f = fixture()
  try {
    await f.emit(`AB${CPR}`)
    f.closePrimary()
    f.emitNow(`C${CPR}`)
    // Rebind the actual provider listeners before the queued windowless model parse settles.
    f.reopenPrimary()
    await f.settle()
    expect(f.windowWrite).toHaveBeenCalledExactlyOnceWith('\x1b[1;3R')
    expect(f.reportCursorPosition).toHaveBeenCalledExactlyOnceWith(1, 4)
    expect(f.modelWrite).not.toHaveBeenCalled()
    await f.emit(`\x1b[2;6H${CPR}`)
    expect(f.windowWrite.mock.calls).toEqual([['\x1b[1;3R'], ['\x1b[2;6R']])
    expect(f.reportCursorPosition).toHaveBeenCalledTimes(1)
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('handles one cursor-position query split across primary closure without replaying the old prefix', async () => {
  const f = fixture()
  try {
    await f.emit('AB\x1b[')
    expect(f.windowWrite).not.toHaveBeenCalled()
    f.closePrimary()
    await f.emit('6n')
    expect(f.windowWrite).not.toHaveBeenCalled()
    expect(f.reportCursorPosition).toHaveBeenCalledExactlyOnceWith(1, 3)
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('does not let an old passive mirror elect the model for a replacement incarnation', async () => {
  const f = fixture()
  try {
    f.closePrimary()
    expect(f.mirrorSource.isCurrent()).toBe(true)
    f.replacePty()
    expect(f.mirrorSource.isCurrent()).toBe(false)
    await f.emit(CPR)
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('does not write a queued predecessor query to a successor process with the same PTY ID', async () => {
  const f = fixture()
  try {
    f.closePrimary()
    f.emitNow(CPR)
    f.replacePty()
    await f.settle()
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('does not borrow a new mirror registration for a previously queued query', async () => {
  const f = fixture()
  try {
    f.closePrimary()
    await f.emit('\x1b[')
    f.emitNow(`6n${OTHER_QUERIES_AND_OUTPUT}`)
    f.detachMirror()
    const successor = f.registerPassive()
    try {
      await f.settle()
      expect(f.reportCursorPosition).not.toHaveBeenCalled()
      expect(f.modelWrite).not.toHaveBeenCalled()
      await f.emit(CPR)
      expect(f.reportCursorPosition).toHaveBeenCalledExactlyOnceWith(1, 1)
      expect(f.modelWrite).not.toHaveBeenCalled()
    } finally {
      successor()
    }
  } finally {
    f.dispose()
  }
})

it.each([
  'terminalModelQueryAuthority',
  'terminalHiddenDeliveryGate',
  'terminalMainSideEffectAuthority'
] as const)('does not bypass a disabled %s policy', async (setting) => {
  const f = fixture({ policy: { [setting]: false } })
  try {
    f.closePrimary()
    await f.emit(`${OTHER_QUERIES_AND_OUTPUT}${CPR}`)
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('does not grant query authority just because another raw preview exists', async () => {
  const f = fixture({ rawPreviewInstead: true })
  try {
    f.closePrimary()
    await f.emit(CPR)
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

it('leaves an existing other query responder in charge and never emits a second model response', async () => {
  const f = fixture()
  const otherView = f.runtime.registerRemoteTerminalViewSubscriber(PTY_ID)
  try {
    f.closePrimary()
    await f.emit(CPR)
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
  } finally {
    otherView()
    f.dispose()
  }
})

it('answers neither serialized replay nor a zero-sequence salvaged copy and leaves daemon-owned replies alone', async () => {
  const f = fixture()
  const daemonWrite = vi.fn()
  const bridge = new PtyStartupIngress({
    intent: { colors: { foreground: '#2e3434', background: '#ffffff' }, deadlineMs: 5_000 },
    write: daemonWrite,
    onEmission: ({ data, transformed, rawStartSeq, rawEndSeq }) =>
      f.emitNow(data, { sequenceChars: rawEndSeq - rawStartSeq, transformed })
  })
  try {
    f.closePrimary()
    f.runtime.seedHeadlessTerminal(PTY_ID, `stale snapshot ${CPR}`)
    await f.settle()
    await f.emit(CPR, { sequenceChars: 0, transformed: true })
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
    bridge.accept('\x1b]10;?\x07')
    await f.settle()
    expect(daemonWrite).toHaveBeenCalledExactlyOnceWith('\x1b]10;rgb:2e2e/3434/3434\x1b\\')
    expect(f.reportCursorPosition).not.toHaveBeenCalled()
    expect(f.modelWrite).not.toHaveBeenCalled()
    expect(f.windowWrite).not.toHaveBeenCalled()
  } finally {
    bridge.drainAndClose()
    f.dispose()
  }
})
