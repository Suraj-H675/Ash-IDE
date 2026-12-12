import type { CreateOrAttachRequest, DaemonRequest } from '../protocol/daemon-rpc-contract'
import { TerminalAttachCanceledError } from '../protocol/daemon-errors'

type PassiveRestoreRequest = Extract<DaemonRequest, { type: 'restoreSavedAgent' }>

// Never spread wire data: a saved pane carries no launch permissions.
export function passivePayload({
  sessionId,
  incarnationId,
  cols,
  rows
}: PassiveRestoreRequest['payload']): CreateOrAttachRequest['payload'] {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    ![cols, rows].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 1000)
  ) {
    throw new TerminalAttachCanceledError('invalid binding')
  }
  return { sessionId, cols, rows, attachOnly: true, stableRestoreIncarnationId: incarnationId }
}
