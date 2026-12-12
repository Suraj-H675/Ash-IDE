/** Only the keyboard modes this initial Linux companion can faithfully encode. */
export type TerminalCompanionKeyboard = {
  applicationCursor: boolean
  applicationKeypad: boolean
}

export type TerminalCompanionFrame = {
  data: string
  cols: number
  rows: number
  sequence: number
  /** Missing while the actual parser has an unsupported keyboard encoding or incomplete escape. */
  keyboard: TerminalCompanionKeyboard | null
}

export type TerminalCompanionState =
  | 'viewing'
  | 'refreshing-grid'
  | 'controlling'
  | 'releasing'
  | 'unavailable'

/** Common host-local deadline. The wait for a receipt is intentionally longer. */
export const COMPANION_KEY_MAX_AGE_MS = 1_500

export type TerminalCompanionEvent =
  | { type: 'frame'; id: number; frame: TerminalCompanionFrame }
  | { type: 'control'; state: TerminalCompanionState }

export type TerminalKeyboardCompanionApi = {
  start(): Promise<boolean>
  painted(id: number): void
  takeControl(): Promise<boolean>
  releaseControl(): void
  key(data: string): Promise<boolean>
  onUpdate(callback: (event: TerminalCompanionEvent) => void): () => void
}

/** Exactly one ordinary key, Alt+character, or legacy xterm keyboard escape; not terminal reports. */
export function isCompanionKeyData(data: unknown): data is string {
  if (typeof data !== 'string' || data.length === 0 || data.length > 24) {
    return false
  }
  const characters = [...data]
  if (characters.length === 1 || (characters.length === 2 && characters[0] === '\x1b')) {
    const key = characters.at(-1)!.codePointAt(0)!
    return !(key >= 0x80 && key <= 0x9f) && !(key >= 0xd800 && key <= 0xdfff)
  }
  if (!data.startsWith('\x1b')) {
    return false
  }
  // Legacy xterm navigation, function keys, modifiers and explicit DEC application keypad.
  // In particular, 200~/201~ (paste) and cursor/device/mouse/focus reports are not keys.
  return /^(?:O[A-DFHMP-SXj-y]|\[(?:Z|[A-DFH]|1;(?:[2-9]|1[0-6])[A-DFHPQS]|(?:2|3|5|6|15|17|18|19|20|21|23|24)(?:;(?:[2-9]|1[0-6]))?~))$/.test(
    data.slice(1)
  )
}
