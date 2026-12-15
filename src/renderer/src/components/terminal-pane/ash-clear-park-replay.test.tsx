// @vitest-environment happy-dom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Terminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import { useAppStore } from '@/store'
import type { ManagedPane, PaneManager } from '@/lib/pane-manager/pane-manager'
import { writeForegroundTerminalChunk } from '@/lib/pane-manager/pane-terminal-foreground-render-settle'
import { attachTerminalScrollIntentTracking } from '@/lib/pane-manager/terminal-scroll-intent-dom-tracking'
import { getTerminalScrollIntentKind } from '@/lib/pane-manager/terminal-scroll-intent'
import { toRemoteRuntimePtyId } from '../../../../shared/remote-runtime/remote-runtime-pty-id'
import { restoreTerminalPaneLayout } from './terminal-pane-layout-restore'
import { useTerminalPaneTitleEffects } from './use-terminal-pane-title-effects'
import { useTerminalPaneLayoutPersistence } from './use-terminal-pane-layout-persistence'
import { captureParkedTerminalBuffers } from './parked-terminal-buffer-capture'
import { releaseReplayGuardsForDisposedTerminal } from './replay-guard'
import type { TerminalLayoutSnapshot } from '../../../../shared/workspace-layout/terminal-tab-types'

const LEAF = '11111111-1111-4111-8111-111111111111'
const WORKTREE = 'fixture-remote::/irrelevant-synthetic-checkout'
const TAB = 'fixture-terminal'
const OLD = 'old scrollback from the prior parked session'
const FRESH = 'actual output after Clear'
const ALT_ON = '\x1b[?1049h'
const ALT_FRAME = 'top row of the live alternate screen'
type AsyncOscParser = {
  registerOscHandler(
    identifier: number,
    callback: (data: string) => boolean | Promise<boolean>
  ): { dispose(): void }
}

const disposers: (() => void)[] = []
const layout: TerminalLayoutSnapshot = {
  root: { type: 'leaf', leafId: LEAF },
  activeLeafId: LEAF,
  expandedLeafId: null
}

afterEach(() => {
  cleanup()
  for (const dispose of disposers.splice(0)) {
    dispose()
  }
  useAppStore.setState(useAppStore.getInitialState(), true)
})

function freshTerminal() {
  const terminal = new Terminal({ cols: 80, rows: 6, allowProposedApi: true })
  const serializeAddon = new SerializeAddon()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the serializer uses the same headless buffer/options API.
  terminal.loadAddon(serializeAddon as unknown as Parameters<typeof terminal.loadAddon>[0])
  const dispose = () => {
    terminal.dispose()
    releaseReplayGuardsForDisposedTerminal(terminal)
  }
  disposers.push(dispose)
  return { terminal, serializeAddon, dispose }
}

function mount(
  paneInput: ReturnType<typeof freshTerminal>,
  startingLayout = layout,
  ptyId?: string
) {
  const pane = {
    id: 1,
    leafId: LEAF,
    terminal: paneInput.terminal,
    serializeAddon: paneInput.serializeAddon,
    container: document.createElement('div')
  }
  pane.container.className = 'pane'
  pane.container.dataset.paneId = '1'
  pane.container.dataset.leafId = LEAF
  const container = document.createElement('div')
  container.append(pane.container)
  const scrollIntent = attachTerminalScrollIntentTracking(pane.terminal, pane.container)
  disposers.push(() => scrollIntent.dispose())
  // oxlint-disable-next-line typescript/consistent-type-assertions -- these are the only pane-manager operations read by capture/Clear/restore.
  const manager = {
    createInitialPane: () => pane,
    getActivePane: () => pane,
    getPanes: () => [pane],
    getLeafIdMap: () => new Map([[1, LEAF]]),
    setActivePane: vi.fn(),
    hasWebglRenderer: () => true
  } as unknown as PaneManager
  const state = useAppStore.getState()
  const managerRef: { current: PaneManager | null } = { current: manager }
  const controller = {
    tabId: TAB,
    worktreeId: WORKTREE,
    isActive: true,
    isVisible: false,
    managerRef,
    containerRef: { current: container },
    initialLayoutRef: { current: startingLayout },
    replayingPanesRef: { current: new Map<number, number>() },
    paneTitles: {},
    paneTitlesRef: { current: {} },
    setPaneTitles: vi.fn(),
    setExpandedPane: vi.fn(),
    expandedPaneIdRef: { current: null },
    expandedStyleSnapshotRef: { current: new Map() },
    clearedScrollbackLeafIdsRef: { current: new Set<string>() },
    removedTitleLeafIdsRef: { current: new Set<string>() },
    paneCount: 1,
    paneTransportsRef: { current: new Map(ptyId ? [[1, { getPtyId: () => ptyId }]] : []) },
    remotePaneLayoutPusherRef: { current: null },
    sessionRestoredBannerPaneIds: new Map(),
    setSessionRestoredBannerPaneIds: vi.fn(),
    setPaneTitleOverlayRects: vi.fn(),
    setTabLayout: state.setTabLayout,
    setTabLocalOnlyScrollback: state.setTabLocalOnlyScrollback
  }
  const { result, unmount } = renderHook(() => {
    useTerminalPaneTitleEffects(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- fixture supplies the production capture effect's fields.
      controller as unknown as Parameters<typeof useTerminalPaneTitleEffects>[0]
    )
    return useTerminalPaneLayoutPersistence(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- fixture supplies the production Clear/persistence hook.
      controller as unknown as Parameters<typeof useTerminalPaneLayoutPersistence>[0]
    )
  })
  return {
    unmount: () => {
      scrollIntent.dispose()
      unmount()
    },
    wheelUp: () =>
      pane.container.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true })),
    retire: () => {
      controller.managerRef.current = null
    },
    clear: () => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- Clear uses only the headless terminal and pane identity.
      result.current.clearPaneScrollback(pane as unknown as ManagedPane)
    },
    restore: (mountFollowsTerminalPark = true) =>
      restoreTerminalPaneLayout({
        manager,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- fixture covers the exact used mount, title and restore fields.
        deps: controller as unknown as Parameters<typeof restoreTerminalPaneLayout>[0]['deps'],
        // oxlint-disable-next-line typescript/consistent-type-assertions -- viewport-blanking set is the only ref read in this restore.
        refs: { restoredViewportBlankingPanesRef: { current: new Set<number>() } } as Parameters<
          typeof restoreTerminalPaneLayout
        >[0]['refs'],
        // oxlint-disable-next-line typescript/consistent-type-assertions -- no real PTY or bindings; only one-shot park intent is read.
        ptyDeps: { mountFollowsTerminalPark } as Parameters<
          typeof restoreTerminalPaneLayout
        >[0]['ptyDeps'],
        initialLayoutHadBuffers: false
      })
  }
}

describe('Clear during ordinary parked terminal replay', () => {
  it.each([
    'no Clear',
    'Clear',
    'retired before Clear barrier',
    'wheel after Clear',
    'normal restore outside park',
    'live alternate replay',
    'alternate entered before Clear settles'
  ] as const)('orders queued history and fresh output (%s)', async (action) => {
    const liveAlternate = action === 'live alternate replay'
    const entersAlternate = action === 'alternate entered before Clear settles'
    const repos = [
      {
        id: 'fixture-remote',
        path: '/synthetic',
        displayName: 'Synthetic checkout',
        badgeColor: '#555',
        addedAt: 1,
        ...(liveAlternate
          ? { executionHostId: 'runtime:fixture' as const }
          : { connectionId: 'fixture-direct-ssh' })
      }
    ]
    useAppStore.setState({
      repos,
      terminalLayoutsByTabId: { [TAB]: layout }
    })
    const first = freshTerminal()
    const earlier = mount(
      first,
      layout,
      liveAlternate ? toRemoteRuntimePtyId('synthetic-live', 'fixture') : undefined
    )
    await new Promise<void>((resolve) =>
      first.terminal.write(liveAlternate ? `${ALT_ON}${ALT_FRAME}\r\n` : `${OLD}\r\n`, resolve)
    )
    expect(
      captureParkedTerminalBuffers({
        worktreeId: WORKTREE,
        tabIds: [TAB],
        repos,
        localOnly: true
      })
    ).toBe(true)
    expect(useAppStore.getState().localOnlyScrollbackByTabId[TAB]?.[LEAF]).toContain(
      liveAlternate ? ALT_FRAME : OLD
    )
    if (liveAlternate) {
      expect(useAppStore.getState().localOnlyScrollbackByTabId[TAB]?.[LEAF]).toContain(ALT_ON)
      expect(useAppStore.getState().terminalLayoutsByTabId[TAB]?.ptyIdsByLeafId?.[LEAF]).toBe(
        toRemoteRuntimePtyId('synthetic-live', 'fixture')
      )
    }
    expect(useAppStore.getState().terminalLayoutsByTabId[TAB]?.buffersByLeafId).toBeUndefined()
    earlier.unmount()
    first.dispose()

    const resumed = freshTerminal()
    const later = mount(resumed, useAppStore.getState().terminalLayoutsByTabId[TAB])
    let release = () => {}
    let entered = () => {}
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const paused = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    disposers.push(release)
    // The pinned xterm parser awaits async OSC handlers; its public typings say boolean only.
    const parser: AsyncOscParser = resumed.terminal.parser
    parser.registerOscHandler(777, () => {
      entered()
      return paused
    })
    // Only the FIFO pause is synthesized. The exact parked bytes came from the production capture.
    resumed.terminal.write('\x1b]777;pause-before-real-history\x07')
    later.restore(action !== 'normal restore outside park')
    await waiting
    expect(resumed.serializeAddon.serialize()).not.toContain(OLD)
    if (entersAlternate) {
      resumed.terminal.write(`${ALT_ON}${ALT_FRAME}\r\n`)
    }
    if (action !== 'no Clear') {
      later.clear()
    }
    if (action === 'wheel after Clear') {
      later.wheelUp()
      expect(getTerminalScrollIntentKind(resumed.terminal)).toBe('pinnedViewport')
    }
    if (action === 'retired before Clear barrier') {
      later.retire()
    }
    expect(useAppStore.getState().localOnlyScrollbackByTabId[TAB]).toBeUndefined()
    const afterWrite = new Promise<void>((resolve, reject) => {
      writeForegroundTerminalChunk(resumed.terminal, FRESH, {
        onParsed: resolve,
        onWriteFailure: reject
      })
    })
    release()
    await afterWrite
    const screen = resumed.serializeAddon.serialize()
    expect(screen.split(FRESH)).toHaveLength(2)
    if (action === 'Clear') {
      expect(screen).not.toContain(OLD)
    } else if (liveAlternate || entersAlternate) {
      expect(resumed.terminal.buffer.active.type).toBe('alternate')
      expect(screen).toContain(ALT_FRAME)
    } else {
      if (action === 'wheel after Clear') {
        expect(getTerminalScrollIntentKind(resumed.terminal)).toBe('pinnedViewport')
      }
      expect(screen.split(OLD)).toHaveLength(2)
      expect(screen.indexOf(OLD)).toBeLessThan(screen.indexOf(FRESH))
    }
  })
})
