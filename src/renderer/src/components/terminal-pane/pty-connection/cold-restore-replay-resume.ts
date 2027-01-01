import {
  applyTerminalLaunchResult,
  captureTerminalLaunchContext
} from './terminal-launch-result-policy'
import { mainStartsPane } from './main-starts-pane'
import type { ReattachPayloadContext } from './reattach-payload-context'
import type { ReattachPayloadSession } from './reattach-payload-session'

// Deferred reattach may still need a saved continuation. A fresh creator has already chosen its startup.
export function applyDeferredColdRestoreResume(
  session: ReattachPayloadSession,
  ctx: ReattachPayloadContext
): boolean {
  if (ctx.freshHistoryOnly || !ctx.connectResult) {
    return false
  }
  const result = ctx.connectResult
  // An existing owner permits history replay, not another saved continuation.
  let resumeUnavailable = Boolean(result.agentResumeUnavailable)
  let preparedStartup =
    mainStartsPane(session) ||
    result.isReattach === true ||
    result.agentResumeRefused ||
    resumeUnavailable
      ? null
      : (ctx.coldRestoreStartup ?? session.buildColdRestoreAgentResumeStartup())
  if (preparedStartup && !ctx.coldRestoreStartup) {
    const rejected = applyTerminalLaunchResult(
      session,
      result,
      captureTerminalLaunchContext(session, preparedStartup),
      'candidate'
    )
    if (rejected) {
      resumeUnavailable = true
      preparedStartup = null
    }
  }
  const didPrepareResume =
    result.isReattach !== true && session.applyColdRestoreAgentResumeStartup(preparedStartup)
  if (resumeUnavailable) {
    // Dropped resume argv starts a new session; the restored banner must not claim the old session returned.
    session.showSessionRestoredBanner('resume-unavailable')
  } else if (didPrepareResume && preparedStartup?.hasSleepingRecord) {
    session.showSessionRestoredBanner()
  }
  if (didPrepareResume) {
    session.keepResumeRecordAfterColdRestoreSpawn(preparedStartup)
  }
  return didPrepareResume
}
