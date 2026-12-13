// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagedPane, PaneManager } from '@/lib/pane-manager/pane-manager'
import { pasteTerminalClipboard } from './terminal-clipboard-paste'
import { pasteTerminalPaneMenuClipboard } from './terminal-pane-menu-paste'
import { createTerminalPanePasteExecution } from './terminal-pane-paste-execution'
import type { PtyTransport } from './pty-transport-types'
import type { TerminalPaneCloseController } from './use-terminal-pane-close-actions'

vi.mock('./terminal-input-activity', () => ({ recordTerminalUserInputForLeaf: vi.fn() }))

function fixtureAs<T extends object>(value: object): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: These fixture doubles only supply members used on the exercised clipboard routes; an unexpected member use fails the test.
  return value as T
}

function fixture() {
  const attachment = { ptyId: 'original-pty' }
  const input: { ptyId: string | null; text: string }[] = []
  const transport = (getPtyId: () => string) =>
    fixtureAs<PtyTransport>({ getPtyId, isConnected: () => true })
  const transports = new Map([[1, transport(() => attachment.ptyId)]])
  const consume = (text: string) => {
    input.push({ ptyId: transports.get(1)?.getPtyId() ?? null, text })
  }
  const terminal = {
    modes: { bracketedPasteMode: false },
    options: {},
    focus: vi.fn(),
    input: consume,
    paste: consume
  }
  const container = document.createElement('div')
  const textarea = document.createElement('textarea')
  container.append(textarea)
  document.body.append(container)
  textarea.focus()
  const pane = fixtureAs<ManagedPane>({ id: 1, leafId: 'same-leaf', terminal, container })
  const error = vi.fn()
  const read = vi.fn<() => Promise<string>>()
  const saveImage = vi.fn<() => Promise<string | null>>().mockResolvedValue(null)
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      ui: {
        readClipboardText: read,
        readClipboardFilePaths: async () => [],
        clipboardHasImage: async () => false,
        saveClipboardImageAsTempFile: saveImage
      }
    }
  })
  const context = {
    managerRef: { current: fixtureAs<PaneManager>({ getPanes: () => [pane] }) },
    paneTransportsRef: { current: transports },
    forceBracketedMultilineTextPaste: false,
    tabId: 'fixture-tab',
    worktreeId: 'fixture-worktree',
    onPasteError: error
  }
  const paste = (source: 'context-menu' | 'right-click') =>
    pasteTerminalPaneMenuClipboard(context, pane, source)
  const execution = createTerminalPanePasteExecution(
    fixtureAs<TerminalPaneCloseController>({ ...context, setTerminalError: error }),
    'linux'
  )
  return {
    paste,
    pasteGesture: execution.pasteFromClipboard.bind(execution, pane),
    read,
    saveImage,
    input,
    error,
    focus: terminal.focus,
    reattach: () => {
      attachment.ptyId = 'replacement-pty'
    },
    replace: () => {
      transports.set(
        1,
        transport(() => 'replacement-pty')
      )
    }
  }
}

afterEach(() => {
  document.body.replaceChildren()
  Reflect.deleteProperty(window, 'api')
})

describe('terminal clipboard paste belongs to the attachment selected by the user', () => {
  it.each([
    { source: 'context-menu' as const, switchTo: 'reattach' as const },
    { source: 'right-click' as const, switchTo: 'replace' as const }
  ])('does not retarget a held $source copy on $switchTo', async ({ source, switchTo }) => {
    const f = fixture()
    const clipboard = Promise.withResolvers<string>()
    f.read.mockReturnValueOnce(clipboard.promise)
    const pending = f.paste(source)
    expect(f.read).toHaveBeenCalledOnce()
    f[switchTo]()
    clipboard.resolve('draft copied for the original pane')
    await pending
    expect(f.input).toEqual([])
    expect(f.focus).not.toHaveBeenCalled()
    expect(f.error).toHaveBeenCalledOnce()

    f.read.mockResolvedValueOnce('fresh draft')
    await f.paste(source)
    expect(f.input).toEqual([{ ptyId: 'replacement-pty', text: 'fresh draft' }])
    expect(f.focus).toHaveBeenCalledOnce()
  })

  it.each(['keyboard', 'paste-event', 'app-menu'] as const)(
    'does not retarget a held %s paste in the same focused pane',
    async (source) => {
      const f = fixture()
      const payload = Promise.withResolvers<string>()
      f.read.mockReturnValueOnce(payload.promise)
      const pending = f.pasteGesture(source)
      expect(f.read).toHaveBeenCalledOnce()
      f.reattach()
      payload.resolve('old draft')
      await pending
      expect(f.input).toEqual([])
      expect(f.error).toHaveBeenCalledOnce()

      f.read.mockResolvedValueOnce('fresh draft')
      await f.pasteGesture(source)
      expect(f.input).toEqual([{ ptyId: 'replacement-pty', text: 'fresh draft' }])
    }
  )

  it('does not paste an image path after the attachment changes during preparation', async () => {
    const f = fixture()
    const payload = Promise.withResolvers<string>()
    f.read.mockResolvedValueOnce('')
    f.saveImage.mockReturnValueOnce(payload.promise)
    const pending = f.paste('context-menu')
    await vi.waitFor(() => expect(f.saveImage).toHaveBeenCalledOnce())
    f.replace()
    payload.resolve('/synthetic/image.png')
    await pending
    expect(f.input).toEqual([])
    expect(f.focus).not.toHaveBeenCalled()
    expect(f.error).toHaveBeenCalledOnce()
  })

  it('does not deliver copied file paths if the attachment changes during image detection', async () => {
    let current = true
    const detected = Promise.withResolvers<boolean>()
    const copiedFiles = {
      readPaths: async () => ['/synthetic/example.txt'],
      hasImage: vi.fn(() => detected.promise),
      paste: vi.fn(async () => {})
    }
    const pending = pasteTerminalClipboard({
      readClipboardText: async () => '',
      saveClipboardImageAsTempFile: vi.fn(async () => null),
      pasteText: vi.fn(),
      copiedFiles,
      isTargetCurrent: () => current
    })
    await vi.waitFor(() => expect(copiedFiles.hasImage).toHaveBeenCalledOnce())
    current = false
    detected.resolve(false)
    await expect(pending).resolves.toEqual({ status: 'skipped', reason: 'stale-target' })
    expect(copiedFiles.paste).not.toHaveBeenCalled()
  })
})
