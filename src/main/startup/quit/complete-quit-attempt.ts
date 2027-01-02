export type QuitDocument = {
  readonly window: object
  readonly frame: object
  readonly epoch: number
}

type Attempt<T> = {
  retirement: T
  document: QuitDocument
  phase: 'starting' | 'requested' | 'confirmed' | 'accepted' | 'closed'
  requestId?: number
}

type Scope<T> = { attempt: Attempt<T>; kind: 'initial' | 'reissue'; beforeQuit: boolean }

/** A retirement capability belongs to one accepted native close, not to the process quit latch. */
export class CompleteQuitAttempt<T> {
  private epoch = 0
  private attempt: Attempt<T> | null = null
  private scope: Scope<T> | null = null

  captureDocument(window: object, frame: object): QuitDocument {
    this.revoke()
    return { window, frame, epoch: this.epoch }
  }

  isCurrentDocument(token: QuitDocument, window: object, frame: object): boolean {
    return token.epoch === this.epoch && token.window === window && token.frame === frame
  }

  begin(
    token: QuitDocument,
    window: object,
    frame: object,
    eligible: boolean,
    retirement: T,
    quit: () => void
  ): boolean {
    if (!eligible || this.attempt || !this.isCurrentDocument(token, window, frame)) {
      return false
    }
    const attempt: Attempt<T> = { document: token, phase: 'starting', retirement }
    this.attempt = attempt
    const scope: Scope<T> = { attempt, kind: 'initial', beforeQuit: false }
    this.scope = scope
    try {
      quit()
    } finally {
      if (this.scope === scope) {
        this.scope = null
      }
      // A reused pending close or a native veto has no newly issued request to carry.
      if (this.attempt === attempt && attempt.phase !== 'requested') {
        this.revoke()
      }
    }
    return true
  }

  beforeQuit(prevented: boolean): void {
    const scope = this.scope
    if (prevented || !scope || scope.attempt !== this.attempt || scope.beforeQuit) {
      this.revoke()
      return
    }
    scope.beforeQuit = true
  }

  requestClose(window: object, frame: object | null, id: number): void {
    const attempt = this.attempt
    if (
      !attempt ||
      this.scope?.kind !== 'initial' ||
      this.scope.attempt !== attempt ||
      !this.scope.beforeQuit ||
      attempt.phase !== 'starting' ||
      attempt.document.window !== window ||
      attempt.document.frame !== frame
    ) {
      this.revoke()
      return
    }
    attempt.requestId = id
    attempt.phase = 'requested'
  }

  confirmClose(window: object, frame: object | null, id: number): void {
    const attempt = this.attempt
    if (
      !attempt ||
      attempt.phase !== 'requested' ||
      attempt.document.window !== window ||
      attempt.document.frame !== frame ||
      attempt.requestId !== id
    ) {
      this.revoke()
      return
    }
    attempt.phase = 'confirmed'
  }

  allowConfirmedClose(window: object): void {
    const attempt = this.attempt
    if (!attempt || attempt.phase !== 'confirmed' || attempt.document.window !== window) {
      this.revoke()
      return
    }
    attempt.phase = 'accepted'
  }

  windowClosed(window: object): void {
    const attempt = this.attempt
    if (!attempt || attempt.phase !== 'accepted' || attempt.document.window !== window) {
      this.revoke()
      return
    }
    attempt.phase = 'closed'
  }

  revoke(): void {
    this.epoch++
    this.attempt = null
    this.scope = null
  }

  reissueAfterAllClosed(eligible: () => boolean, quit: () => void): void {
    const attempt = this.attempt
    if (!attempt || attempt.phase !== 'closed' || !eligible()) {
      this.revoke()
      quit()
      return
    }
    this.scope = { attempt, kind: 'reissue', beforeQuit: false }
    try {
      quit()
    } finally {
      // A deferred will-quit cannot borrow this synchronous invocation.
      this.revoke()
    }
  }

  consumeCommittedQuit(): T | null {
    const scope = this.scope
    if (
      scope?.kind !== 'reissue' ||
      !scope.beforeQuit ||
      scope.attempt !== this.attempt ||
      scope.attempt.phase !== 'closed'
    ) {
      return null
    }
    const retirement = scope.attempt.retirement
    this.revoke()
    return retirement
  }
}

export const completeQuitAttempt = new CompleteQuitAttempt<() => Promise<void>>()
