/** One workbench close negotiation from main, held through every renderer guard. */
export type WindowCloseRequest = {
  isQuitting: boolean
  requestId: number
}
