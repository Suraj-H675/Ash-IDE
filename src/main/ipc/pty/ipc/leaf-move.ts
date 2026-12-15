import { getPtyIpc } from '../pty-host-bindings'
import type { Store } from '../../../persistence/loading-store/store'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { rekeyMovedPaneOwners } from '../../../runtime/moved-pane-owner-rekey'
import { commitRelayedPaneMove } from '../../../window/terminal-pane-move-commit-fence'
import { isPtyIncarnationId } from '../../../../shared/terminal/pty/lifecycle/pty-incarnation'
import {
  isTerminalLeafMoveRequest,
  type TerminalLeafMoveRequest,
  type TerminalLeafMoveResult
} from '../../../../shared/workspace-layout/terminal-leaf-move'

/** Durable move first; agent-status and orchestration keys follow only a committed move. */
export async function commitLeafMoveAndRekey(
  deps: {
    store?: { moveTerminalLeafToNewTab?: Store['moveTerminalLeafToNewTab'] }
    runtime?: OrcaRuntimeService
  },
  request: TerminalLeafMoveRequest,
  expectedSourceIncarnationId?: string
): Promise<TerminalLeafMoveResult> {
  const result = await (expectedSourceIncarnationId === undefined
    ? deps.store?.moveTerminalLeafToNewTab?.(request)
    : deps.store?.moveTerminalLeafToNewTab?.(request, expectedSourceIncarnationId))
  if (!result) {
    return expectedSourceIncarnationId === undefined
      ? { status: 'not_held' }
      : { status: 'refused', reason: 'pty_mismatch' }
  }
  if (result.status !== 'moved') {
    return result
  }
  rekeyMovedPaneOwners(deps.runtime, { ...request, ptyId: result.ptyId })
  return result
}

export function installPtyLeafMoveIpcHandler(deps: {
  store?: Store
  runtime?: OrcaRuntimeService
}): void {
  getPtyIpc().handle(
    'pty:moveLeafToNewTab',
    async (event, args: unknown, expectedSourceIncarnationId?: unknown) => {
      if (
        !isTerminalLeafMoveRequest(args) ||
        (expectedSourceIncarnationId !== undefined &&
          (!args.ptyId || !isPtyIncarnationId(expectedSourceIncarnationId)))
      ) {
        return { status: 'refused', reason: 'invalid_request' } satisfies TerminalLeafMoveResult
      }
      return commitRelayedPaneMove(event.sender, args.targetTabId, () =>
        commitLeafMoveAndRekey(
          deps,
          args,
          typeof expectedSourceIncarnationId === 'string' ? expectedSourceIncarnationId : undefined
        )
      )
    }
  )
}
