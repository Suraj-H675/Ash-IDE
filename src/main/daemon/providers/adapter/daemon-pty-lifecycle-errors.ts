export class FinalCheckpointWaitExpiredError extends Error {
  constructor(sessionId: string) {
    super(`Final history checkpoint did not settle within the teardown deadline: ${sessionId}`)
    this.name = 'FinalCheckpointWaitExpiredError'
  }
}

export class FinalCheckpointNotCommittedError extends Error {
  constructor(sessionId: string) {
    super(`Final history checkpoint did not commit: ${sessionId}`)
    this.name = 'FinalCheckpointNotCommittedError'
  }
}

export class TerminalKilledError extends Error {
  constructor(sessionId: string) {
    super(`Session "${sessionId}" was explicitly killed`)
    this.name = 'TerminalKilledError'
  }
}
