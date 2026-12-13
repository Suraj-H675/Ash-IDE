import { useCallback, useRef, useState } from 'react'
import { useAppStore } from '@/store'
import { CLOSE_DIALOG_DEBOUNCE_MS } from './terminal-workspace-model'
import {
  assessWindowCloseRunningWork,
  type WindowCloseRunningWork
} from './terminal/window-close-running-work'
import type { TerminalWorkspaceProjectionController } from './use-terminal-workspace-projection'
import {
  getWindowCloseRequestHandler,
  runWithWindowCloseCheckpointScope
} from './window-close-request-coordinator'
import { showShutdownCheckpointFailureToast } from '@/lib/shutdown-checkpoint-failure-toast'
import type { WindowCloseRequest } from '../../../shared/window-close-request'

export function useTerminalEditorCloseFoundation(
  controller: Pick<TerminalWorkspaceProjectionController, 'openFiles'>
) {
  const { openFiles } = controller
  const [saveDialogFileId, setSaveDialogFileId] = useState<string | null>(null)
  const saveDialogFile = saveDialogFileId
    ? openFiles.find((file) => file.id === saveDialogFileId)
    : null
  const pendingEditorCloseQueueRef = useRef<string[]>([])
  // Why: a close request can carry what to do once its file actually closes; cancel drops it.
  const closedReactionsRef = useRef(new Map<string, () => void>())
  const inFlightSaveFileIdRef = useRef<string | null>(null)
  const isClosingRef = useRef(false)
  const closeDialogDebounceTimersRef = useRef<Set<number>>(new Set())
  const releaseCloseDialogGuardAfterDebounce = useCallback(() => {
    const timer = window.setTimeout(() => {
      closeDialogDebounceTimersRef.current.delete(timer)
      isClosingRef.current = false
    }, CLOSE_DIALOG_DEBOUNCE_MS)
    closeDialogDebounceTimersRef.current.add(timer)
  }, [])
  const [windowCloseDialogOpen, setWindowCloseDialogOpen] = useState(false)
  // Distinguish reported live work from unreachable hosts; loss of contact cannot prove running processes (ssh-execution-boundary.md).
  const [windowCloseDialogKind, setWindowCloseDialogKind] =
    useState<Exclude<WindowCloseRunningWork['kind'], 'none'>>('running')
  const windowCloseAfterDirtyRef = useRef<WindowCloseRequest | null>(null)
  const windowCloseAfterProcessCheckRef = useRef<WindowCloseRequest | null>(null)

  const takeProcessCloseRequest = useCallback(() => {
    const request = windowCloseAfterProcessCheckRef.current
    windowCloseAfterProcessCheckRef.current = null
    setWindowCloseDialogOpen(false)
    return request
  }, [])

  const cancelNativeWindowClose = useCallback(() => {
    const request = takeProcessCloseRequest()
    if (request) {
      window.api.ui.cancelWindowClose(request.requestId)
    }
  }, [takeProcessCloseRequest])

  const confirmNativeWindowClose = useCallback(() => {
    const request = takeProcessCloseRequest()
    if (!request) {
      return
    }
    const resumeEditorClose = getWindowCloseRequestHandler()
    if (resumeEditorClose && useAppStore.getState().openFiles.some((file) => file.isDirty)) {
      // Reuse the current editor admission for this request, not the completed process check.
      resumeEditorClose(request)
      return
    }
    // Capture only after every close guard commits so canceled process prompts cannot consume App’s unload guard.
    const accepted = runWithWindowCloseCheckpointScope(() =>
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    )
    if (!accepted) {
      // Report checkpoint-vetoed quits instead of silently trapping the window (#15352); dirty-file vetoes provide no reason.
      window.api.ui.cancelWindowClose(request.requestId)
      showShutdownCheckpointFailureToast()
      return
    }
    window.api.ui.confirmWindowClose(request.requestId)
  }, [takeProcessCloseRequest])

  const proceedToNativeWindowClose = useCallback(
    (request: WindowCloseRequest) => {
      windowCloseAfterProcessCheckRef.current = request
      void assessWindowCloseRunningWork({ isQuitting: request.isQuitting })
        .then((runningWork) => {
          if (windowCloseAfterProcessCheckRef.current !== request) {
            return
          }
          if (runningWork.kind === 'none') {
            confirmNativeWindowClose()
            return
          }
          setWindowCloseDialogKind(runningWork.kind)
          setWindowCloseDialogOpen(true)
        })
        // Assessment exceptions prove neither live nor exited work; fall through so an unexpected store error cannot trap the window.
        .catch(() => {
          if (windowCloseAfterProcessCheckRef.current === request) {
            confirmNativeWindowClose()
          }
        })
    },
    [confirmNativeWindowClose]
  )

  return {
    saveDialogFileId,
    setSaveDialogFileId,
    saveDialogFile,
    pendingEditorCloseQueueRef,
    closedReactionsRef,
    inFlightSaveFileIdRef,
    isClosingRef,
    closeDialogDebounceTimersRef,
    releaseCloseDialogGuardAfterDebounce,
    windowCloseDialogOpen,
    windowCloseDialogKind,
    windowCloseAfterDirtyRef,
    cancelNativeWindowClose,
    confirmNativeWindowClose,
    proceedToNativeWindowClose
  }
}

export type TerminalEditorCloseFoundation = TerminalWorkspaceProjectionController &
  ReturnType<typeof useTerminalEditorCloseFoundation>
