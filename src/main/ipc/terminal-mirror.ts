import { app, BrowserWindow, ipcMain, type IpcMainEvent, type WebFrameMain } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { getLocalPtyProvider, resolvePtyExecutionHost } from './pty/provider/registry'
import { isValidPaneKey } from './pty/pane/key-state'
import { observeAcceptedLocalPtyResize } from './pty/delivery/local-pty-resize-observer'
import { abortWhenRendererGone } from './renderer-lifetime-abort'
import { TerminalMirrorFeed } from './terminal-mirror-feed'
import { isRegisteredWorkbenchMainFrameEvent } from './ui'
import type { PtyAttachedLiveScreen } from '../providers/pty-provider-contract'

export const TERMINAL_MIRROR_START_TIMEOUT_MS = 10_000

export function registerTerminalMirrorHandlers(runtime: OrcaRuntimeService): void {
  let active: { window: BrowserWindow; ptyId: string; incarnationId: string } | undefined
  let opening = false
  let frameId = 0
  let connection: { frame: WebFrameMain; feed: TerminalMirrorFeed } | undefined
  let pendingStart:
    | {
        contents: BrowserWindow['webContents']
        url: string
        deadline: ReturnType<typeof setTimeout>
        start(frame: WebFrameMain): boolean
      }
    | undefined

  ipcMain.handle(
    'terminalMirror:open',
    async (event, paneKey: unknown, expectedPtyId: unknown): Promise<boolean> => {
      if (
        process.platform !== 'linux' ||
        !isRegisteredWorkbenchMainFrameEvent(event) ||
        !isValidPaneKey(paneKey) ||
        typeof expectedPtyId !== 'string' ||
        expectedPtyId.length === 0 ||
        expectedPtyId.length > 4096
      ) {
        return false
      }
      const source = runtime.captureLocalTerminalMirrorSource(paneKey, expectedPtyId)
      const provider = getLocalPtyProvider()
      const readScreen = provider.getAttachedLiveScreen?.bind(provider)
      if (
        !source ||
        !readScreen ||
        resolvePtyExecutionHost(source.ptyId) !== LOCAL_EXECUTION_HOST_ID
      ) {
        return false
      }
      let unavailableWindow: BrowserWindow | undefined
      if (active && !active.window.isDestroyed()) {
        if (active.ptyId !== source.ptyId || active.incarnationId !== source.incarnationId) {
          return false
        }
        const contents = active.window.webContents
        if (
          !contents.isDestroyed() &&
          (pendingStart?.contents === contents || connection?.frame === contents.mainFrame)
        ) {
          active.window.focus()
          return true
        }
        // The old document cannot follow a replacement attachment. Only a fresh,
        // trusted Open may replace it, and only after a new grant succeeds.
        unavailableWindow = active.window
      }
      if (opening) {
        return false
      }
      const isCurrent = () =>
        source.isCurrent() &&
        getLocalPtyProvider() === provider &&
        resolvePtyExecutionHost(source.ptyId) === LOCAL_EXECUTION_HOST_ID
      // Pin the existing daemon attachment during the trusted workbench action.
      // The first paint is a fresh read and must use that exact grant.
      const opener = event.senderFrame
      const openerLifetime = abortWhenRendererGone(event.sender)
      opening = true
      let grant: PtyAttachedLiveScreen | null
      try {
        grant = await readScreen(source.ptyId, source.incarnationId)
      } catch {
        return false
      } finally {
        openerLifetime.dispose()
        opening = false
      }
      if (
        !grant?.attachmentId ||
        openerLifetime.signal.aborted ||
        event.senderFrame !== opener ||
        !isRegisteredWorkbenchMainFrameEvent(event) ||
        !isCurrent()
      ) {
        return false
      }
      const { attachmentId, reportCursorPosition } = grant

      const localPath = join(__dirname, '../renderer/terminal-mirror.html')
      const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
      const url = devUrl
        ? new URL('terminal-mirror.html', `${devUrl.replace(/\/$/, '')}/`).href
        : pathToFileURL(localPath).href
      const window = new BrowserWindow({
        title: 'Ash IDE · Read-only live terminal',
        width: 820,
        height: 520,
        show: false,
        backgroundColor: '#111318',
        webPreferences: {
          preload: join(__dirname, 'terminal-mirror-preload.js'),
          partition: 'ash-terminal-mirror',
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webviewTag: false,
          devTools: false
        }
      })
      const contents = window.webContents
      if (unavailableWindow && !unavailableWindow.isDestroyed()) {
        unavailableWindow.destroy()
      }
      active = { window, ptyId: source.ptyId, incarnationId: source.incarnationId }
      window.removeMenu()
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('will-frame-navigate', (navigation) => navigation.preventDefault())
      contents.session.setPermissionRequestHandler((_sender, _permission, callback) =>
        callback(false)
      )
      contents.session.setPermissionCheckHandler(() => false)

      const retire = () => {
        if (!window.isDestroyed()) {
          window.destroy()
        }
      }
      const retirePending = () => {
        if (pendingStart?.contents === contents) {
          retire()
        }
      }
      window.once('closed', () => {
        source.signal.removeEventListener('abort', retirePending)
        contents.off('render-process-gone', retire)
        if (pendingStart?.contents === contents) {
          clearTimeout(pendingStart.deadline)
          pendingStart = undefined
        }
        if (active?.window === window) {
          connection?.feed.close()
          active = undefined
        }
      })
      // Retire even before the renderer starts. A deliberate Open must validate a fresh document.
      contents.once('render-process-gone', retire)
      window.once('ready-to-show', () => window.show())

      // This window, document and source are fixed by the main-process open action.
      pendingStart = {
        contents,
        url,
        // No feed or paint deadline exists until this exact renderer invokes Start.
        deadline: setTimeout(() => {
          if (pendingStart?.contents === contents) {
            pendingStart = undefined
            retire()
          }
        }, TERMINAL_MIRROR_START_TIMEOUT_MS),
        start(frame) {
          source.signal.removeEventListener('abort', retirePending)
          if (!isCurrent()) {
            retire()
            return false
          }
          // Initial navigation has already committed. Its successor cannot inherit this feed.
          const lifetime = abortWhenRendererGone(contents)
          const cleanups: (() => void)[] = [lifetime.dispose]
          const isDocumentCurrent = () =>
            !lifetime.signal.aborted &&
            !contents.isDestroyed() &&
            !frame.detached &&
            frame === contents.mainFrame &&
            frame.url === url
          let publishedBoundScreen = false
          const feed = new TerminalMirrorFeed(
            {
              isCurrent,
              read: (attachmentId) => readScreen(source.ptyId, source.incarnationId, attachmentId)
            },
            attachmentId,
            (update) => {
              if (isDocumentCurrent()) {
                try {
                  frame.send('terminalMirror:update', update)
                  if (update.type === 'screen') {
                    publishedBoundScreen = true
                  }
                } catch {
                  feed.close()
                }
              }
            },
            () => ++frameId,
            () => {
              if (connection?.feed === feed) {
                connection = undefined
              }
              for (const dispose of cleanups.splice(0)) {
                dispose()
              }
            }
          )
          connection = { frame, feed }
          const gone = () => feed.close()
          const unavailable = () => feed.unavailable()
          const changed = () => feed.invalidate()
          lifetime.signal.addEventListener('abort', gone, { once: true })
          source.signal.addEventListener('abort', unavailable, { once: true })
          cleanups.push(
            () => lifetime.signal.removeEventListener('abort', gone),
            () => source.signal.removeEventListener('abort', unavailable),
            reportCursorPosition
              ? runtime.registerPassiveTerminalMirror(source.ptyId, {
                  isCurrent: () => publishedBoundScreen && isDocumentCurrent() && isCurrent(),
                  reportCursorPosition
                })
              : runtime.registerRawTerminalViewSubscriber(source.ptyId),
            runtime.subscribeToTerminalData(source.ptyId, changed),
            runtime.subscribeToTerminalResize(source.ptyId, changed),
            observeAcceptedLocalPtyResize(source.ptyId, changed)
          )
          if (provider.onWriteUnavailable) {
            cleanups.push(
              provider.onWriteUnavailable(({ id }) => {
                if (id === source.ptyId) {
                  unavailable()
                }
              })
            )
          }
          const releaseExit = runtime.subscribeToPtyExit(source.ptyId, unavailable)
          if (connection?.feed !== feed) {
            releaseExit()
            return false
          }
          cleanups.push(releaseExit)
          feed.invalidate()
          return true
        }
      }
      // Once Start takes over, source loss belongs to the feed's Unavailable state.
      source.signal.addEventListener('abort', retirePending, { once: true })
      if (source.signal.aborted) {
        retirePending()
        return false
      }

      // loadURL/loadFile are main-owned; links and frame navigations stay blocked.
      void (devUrl ? window.loadURL(url) : window.loadFile(localPath)).catch(retire)
      return true
    }
  )

  ipcMain.handle('terminalMirror:start', (event): boolean => {
    const request = pendingStart
    const frame = event.senderFrame
    if (
      !request ||
      !active ||
      request.contents !== event.sender ||
      event.sender.isDestroyed() ||
      !frame ||
      frame.detached ||
      frame !== event.sender.mainFrame ||
      frame.url !== request.url
    ) {
      return false
    }
    clearTimeout(request.deadline)
    pendingStart = undefined
    return request.start(frame)
  })
  ipcMain.on('terminalMirror:painted', (event: IpcMainEvent, id: unknown) => {
    const live = connection
    if (
      live &&
      active?.window.webContents === event.sender &&
      event.senderFrame === live.frame &&
      !live.frame.detached &&
      event.sender.mainFrame === live.frame &&
      typeof id === 'number' &&
      Number.isSafeInteger(id)
    ) {
      live.feed.painted(id)
    }
  })
}
