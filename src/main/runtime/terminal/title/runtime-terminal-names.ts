import type {
  RuntimeTerminalRename,
  RuntimeTerminalSetPaneTitle
} from '../../../../shared/runtime-terminal-contracts'
import { ORCA_LAYOUT_OWNER_IS_MAIN } from '../../../../shared/layout-owner-switch'
import { parsePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import { OrcaRuntimeWithRemoveManagedWorktree } from '../../workspaces/removal/workspace-removal'

const PANE_TITLE_ATTACH_TIMEOUT_MS = 1_500

export abstract class RuntimeTerminalNames extends OrcaRuntimeWithRemoveManagedWorktree {
  async renameTerminal(handle: string, title: string | null): Promise<RuntimeTerminalRename> {
    // Switch point: a terminal main owns is renamed in main's layout, with or without a window.
    const mainRename = ORCA_LAYOUT_OWNER_IS_MAIN
      ? await this.renameTerminalInMainLayout(handle, title)
      : null
    if (mainRename) {
      return mainRename
    }
    const pty = this.getLivePtyForHandle(handle)
    if (pty) {
      // Keep manual names out of process-title evidence or they read as the shell reclaiming the pane (#20626).
      pty.pty.manualTitle = title?.trim() || null
      const recordedTabId = (): string | null => this.paneOfPty(pty.pty).tabId
      this.touchMobileSessionSnapshotsForPty(pty.pty.ptyId)
      // Persist headless custom titles so restart cannot lose a rename.
      const tabIdForTitle = !this.notifier?.renameTerminal ? recordedTabId() : null
      if (tabIdForTitle) {
        this.persistHeadlessTerminalTitle(pty.pty.worktreeId, tabIdForTitle, title)
        // Publish manual titles: paired desktops prefer saved-session names over live titles (#29975).
        const customTitle = title?.trim() || null
        this.applyHeadlessSessionTabPropsToSnapshot(pty.pty.worktreeId, tabIdForTitle, {
          customTitle,
          // Reset must also drop a name saved while sleeping.
          ...(customTitle === null
            ? {
                title: this.headlessTerminalFallbackTitle(pty.pty.worktreeId, tabIdForTitle)
              }
            : {})
        })
      }
      for (const leaf of this.leaves.values()) {
        if (leaf.ptyId === pty.pty.ptyId) {
          this.notifier?.renameTerminal(leaf.tabId, title)
          return { handle, tabId: leaf.tabId, title }
        }
      }
      const tabId = recordedTabId() ?? pty.record.tabId
      // A notifier can exist before its pane graph; retain the rename on the known tab.
      if (this.notifier?.renameTerminal && tabId) {
        this.persistHeadlessTerminalTitle(pty.pty.worktreeId, tabId, title)
        this.notifier.renameTerminal(tabId, title)
      }
      return { handle, tabId, title }
    }
    this.assertGraphReady()
    const { leaf } = this.getLiveLeafForHandle(handle)
    this.notifier?.renameTerminal(leaf.tabId, title)
    return { handle, tabId: leaf.tabId, title }
  }

  /** Names one pane of a split; the tab's own name is untouched. */
  async setPaneTitle(
    handle: string,
    title: string | null,
    signal?: AbortSignal
  ): Promise<RuntimeTerminalSetPaneTitle> {
    if (signal?.aborted) {
      throw new Error('request_aborted')
    }
    // Switch point: a pane main owns is named in main's layout, with or without a window.
    const mainTitle = ORCA_LAYOUT_OWNER_IS_MAIN
      ? await this.setPaneTitleInMainLayout(handle, title)
      : null
    if (mainTitle) {
      return mainTitle
    }
    const pending = this.capturePendingWindowPaneTitle(handle)
    if (pending) {
      await this.waitForPendingWindowPaneTitle(handle, pending, signal)
      if (!pending.current()) {
        throw new Error('terminal_handle_stale')
      }
    }
    if (signal?.aborted) {
      throw new Error('request_aborted')
    }
    const { leaf } = this.getLiveLeafForHandle(handle)
    if (pending && (!leaf.connected || !pending.matches(leaf))) {
      throw new Error('terminal_handle_stale')
    }
    if (!this.getAvailableAuthoritativeWindow() || !this.notifier?.setPaneTitle) {
      throw new Error('Pane titles require a running Ash IDE desktop with set-pane-title support')
    }
    const normalizedTitle = title?.trim() || null
    if (!this.notifier.setPaneTitle(leaf.tabId, leaf.leafId, normalizedTitle)) {
      throw new Error('runtime_unavailable')
    }
    return { handle, tabId: leaf.tabId, leafId: leaf.leafId, title: normalizedTitle }
  }

  /** Create can acknowledge the renderer's reveal before its first exact pane binding is published. */
  private capturePendingWindowPaneTitle(handle: string) {
    const handleRecord = this.handles.get(handle)
    const ptyId = handleRecord?.ptyId
    const window = this.getAvailableAuthoritativeWindow()
    const notifier = this.notifier
    const epoch = this.rendererGraphEpoch
    if (
      !ptyId ||
      handleRecord.runtimeId !== this.runtimeId ||
      handleRecord.rendererGraphEpoch !== epoch ||
      handleRecord.tabId !== `pty:${ptyId}` ||
      handleRecord.leafId !== `pty:${ptyId}` ||
      this.handleByPtyId.get(ptyId) !== handle ||
      this.graphStatus !== 'ready' ||
      !window ||
      !notifier?.setPaneTitle
    ) {
      return null
    }
    const pty = this.ptysById.get(ptyId)
    const recorded = pty && this.paneOfPty(pty)
    const pane = parsePaneKey(recorded?.paneKey ?? '')
    if (
      !pty?.connected ||
      !pty.incarnationId ||
      pty.connectionId !== null ||
      !pty.runtimeSessionOwned ||
      !pane ||
      recorded?.tabId !== pane.tabId ||
      recorded.recordedAtGraphSequence < this.graphSequence
    ) {
      return null
    }
    const { incarnationId, worktreeId } = pty
    const lifecycle = this.getPtyLifecycleSignal(ptyId)
    const leaf = () => this.leaves.get(this.getLeafKey(pane.tabId, pane.leafId))
    const matches = (candidate: {
      tabId: string
      leafId: string
      worktreeId: string
      ptyId: string | null
    }) =>
      candidate.tabId === pane.tabId &&
      candidate.leafId === pane.leafId &&
      candidate.worktreeId === worktreeId &&
      candidate.ptyId === ptyId
    return {
      lifecycle,
      leaf,
      matches,
      current: () =>
        !lifecycle.aborted &&
        this.graphStatus === 'ready' &&
        this.rendererGraphEpoch === epoch &&
        this.getAvailableAuthoritativeWindow() === window &&
        this.notifier === notifier &&
        this.handleByPtyId.get(ptyId) === handle &&
        this.ptysById.get(ptyId) === pty &&
        pty.incarnationId === incarnationId &&
        pty.worktreeId === worktreeId &&
        pty.connectionId === null &&
        pty.connected &&
        this.paneOfPty(pty).paneKey === recorded.paneKey
    }
  }

  private waitForPendingWindowPaneTitle(
    handle: string,
    pending: NonNullable<ReturnType<RuntimeTerminalNames['capturePendingWindowPaneTitle']>>,
    signal?: AbortSignal
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', aborted)
        pending.lifecycle.removeEventListener('abort', retired)
        const index = this.graphSyncCallbacks.indexOf(check)
        if (index !== -1) {
          this.graphSyncCallbacks.splice(index, 1)
        }
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }
      const aborted = () => finish(new Error('request_aborted'))
      const retired = () => finish(new Error('terminal_handle_stale'))
      const check = () => {
        if (signal?.aborted) {
          return aborted()
        }
        const leaf = pending.leaf()
        if (!pending.current() || (leaf?.ptyId && !pending.matches(leaf))) {
          return retired()
        }
        const adopted = this.handles.get(handle)
        if (!adopted) {
          return retired()
        }
        if (leaf?.connected && pending.matches(leaf) && pending.matches(adopted)) {
          finish()
        }
      }
      const timer = setTimeout(() => {
        if (!pending.current()) {
          return retired()
        }
        finish(
          new Error(
            'The terminal is running, but its pane is not ready for a title yet. Retry with the same terminal handle.'
          )
        )
      }, PANE_TITLE_ATTACH_TIMEOUT_MS)
      signal?.addEventListener('abort', aborted, { once: true })
      pending.lifecycle.addEventListener('abort', retired, { once: true })
      this.graphSyncCallbacks.push(check)
      check()
    })
  }
}
