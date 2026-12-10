import type { PtyRendererDelivery } from '../session'
import { getPtyIpc } from '../pty-host-bindings'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { createPtyWriteInput, type PtyWritePayload } from './write-input'
import { installPtyTerminalAttentionIpcHandler } from './terminal-attention'
import { dispatchDesktopHumanInput } from './desktop-human-input'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import type { DesktopInputEndpoint } from '../../../providers/pty-provider-contract'

export function installPtyWriteIpcHandlers(deps: {
  mainWindow?: PtyRendererDelivery
  runtime?: OrcaRuntimeService
}): void {
  const ipcMain = getPtyIpc()
  const { runtime } = deps
  const {
    writePtyInput,
    writePtyInputAccepted,
    isPtyWritePayload,
    isPtyViewportClaimPayload,
    isPtyWriteEventFromMainWindow
  } = createPtyWriteInput(deps)

  const hostViewportClaimTails = new Map<string, Promise<boolean>>()
  // Input from every client lands here; agent sleep reads it back with who else is viewing.
  installPtyTerminalAttentionIpcHandler(deps)

  const routeWrite = (
    event: IpcMainEvent | IpcMainInvokeEvent,
    args: PtyWritePayload,
    acknowledged: boolean
  ): boolean | Promise<boolean> => {
    const write = (endpoint?: DesktopInputEndpoint) => {
      const send = () =>
        acknowledged ? writePtyInputAccepted(args, endpoint) : writePtyInput(args, endpoint)
      const claim = hostViewportClaimTails.get(args.id)
      if (claim && endpoint?.legacy) {
        return false
      }
      return claim ? claim.then((claimed) => claimed && send()) : send()
    }
    return runtime && args.inputKind === 'driving'
      ? dispatchDesktopHumanInput(event, args.id, args.data, write, () =>
          isPtyWriteEventFromMainWindow(event)
        )
      : write()
  }

  ipcMain.on('pty:write', (event, args: unknown) => {
    if (!isPtyWriteEventFromMainWindow(event) || !isPtyWritePayload(args)) {
      return
    }
    const result = routeWrite(event, args, false)
    if (typeof result !== 'boolean') {
      void result.catch(() => {})
    }
  })
  ipcMain.handle('pty:writeAccepted', (event, args: unknown): boolean | Promise<boolean> => {
    if (!isPtyWriteEventFromMainWindow(event) || !isPtyWritePayload(args)) {
      return false
    }
    return routeWrite(event, args, true)
  })

  ipcMain.removeAllListeners('pty:claimViewport')
  ipcMain.on('pty:claimViewport', (event, args: unknown) => {
    if (!isPtyWriteEventFromMainWindow(event) || !runtime || !isPtyViewportClaimPayload(args)) {
      return
    }
    const prior = hostViewportClaimTails.get(args.id)
    // A second mirrored pane must join the in-flight resize claim before input, never replace it with a no-op.
    const claim = (
      prior
        ? prior.then(
            () => runtime.claimRemoteDesktopHost(args.id, args.cols, args.rows),
            () => runtime.claimRemoteDesktopHost(args.id, args.cols, args.rows)
          )
        : runtime.claimRemoteDesktopHost(args.id, args.cols, args.rows)
    ).catch((error) => {
      // Claim failure drops gated input; surface it instead of failing silently.
      console.error('[pty] remote desktop host claim failed; gated input will be discarded', error)
      return false
    })
    hostViewportClaimTails.set(args.id, claim)
    void claim.then(() => {
      if (hostViewportClaimTails.get(args.id) === claim) {
        hostViewportClaimTails.delete(args.id)
      }
    })
  })
}
