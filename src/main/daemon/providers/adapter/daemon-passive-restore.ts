import type { PtySpawnOptions } from '../../../providers/pty-provider-contract'
import type { DaemonClient } from '../../transport/client/daemon-client'
import type { DaemonCreateOrAttachResult } from '../../protocol/daemon-create-or-attach-result'
import { TerminalSessionOwnerUnverifiedError } from '../../protocol/daemon-errors'
import { isPtyIncarnationId } from '../../../../shared/terminal/pty/lifecycle/pty-incarnation'

/** Capture before waiting for history. Reconnecting or retrying could target a different owner. */
export function capturePassiveRestore(client: DaemonClient, opts: PtySpawnOptions) {
  if (!opts.passiveRestore) {
    return undefined
  }
  const { sessionId, expectedIncarnationId: incarnationId, cols, rows, signal } = opts
  const current = client.captureConnectedPair()
  if (
    !current ||
    !client.supportsPassiveRestore ||
    !sessionId ||
    !isPtyIncarnationId(incarnationId) ||
    !opts.expectedIncarnationIsAuthoritative ||
    !opts.attachOnly ||
    opts.agentSessionEnsure ||
    opts.isNewSession
  ) {
    throw new TerminalSessionOwnerUnverifiedError(sessionId ?? 'missing session')
  }
  return async () => {
    if (!current() || signal?.aborted) {
      throw new TerminalSessionOwnerUnverifiedError(sessionId)
    }
    const result = await client.request<DaemonCreateOrAttachResult>(
      'restoreSavedAgent',
      { sessionId, incarnationId, cols, rows },
      undefined,
      signal
    )
    // Do not feed malformed answers into normal create/replace/retire recovery.
    if (
      !current() ||
      signal?.aborted ||
      result?.isNew !== false ||
      result.incarnationId !== incarnationId ||
      result.agentSessionEnsure
    ) {
      throw new TerminalSessionOwnerUnverifiedError(sessionId)
    }
    return result
  }
}
