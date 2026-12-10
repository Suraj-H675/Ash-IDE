import type { PtyApi } from '../../../preload/api/pty-api'
import type { TerminalInputKind } from '../../../shared/terminal/input/terminal-input-kind'

/** Local half of verified renderer dispatch; no renderer retry after a human write attempt. */
export async function sendLocalTerminalInputVerified(
  bridge: Pick<PtyApi, 'write' | 'writeAccepted'>,
  ptyId: string,
  data: string,
  inputKind: TerminalInputKind,
  options?: { requireWriteSettlement?: true }
): Promise<boolean> {
  if (options?.requireWriteSettlement) {
    // An answer that dismisses its card must never fall back to unacknowledged input.
    return await bridge.writeAccepted(ptyId, data, inputKind, options)
  }
  const humanInput = inputKind === 'driving'
  const accepted = await bridge.writeAccepted(
    ptyId,
    data,
    inputKind,
    humanInput ? { allowUnacknowledgedLegacyWrite: true } : undefined
  )
  if (!accepted && !humanInput) {
    // Preserve the preexisting fire-and-forget path for nonhuman callers.
    bridge.write(ptyId, data, inputKind)
    return true
  }
  return accepted
}
