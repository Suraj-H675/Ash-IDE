import type { Event } from 'electron'

const BOUNDS_SAVE_DELAY_MS = 500

/** Debounce size/move events, but keep an outstanding valid change on orderly close. */
export function createWindowBoundsPersistence(persistBounds: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let frozen = false
  let disposed = false

  function cancelTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function schedule(): void {
    if (frozen || disposed) {
      return
    }
    pending = true
    cancelTimer()
    timer = setTimeout(() => {
      timer = undefined
      pending = false
      persistBounds()
    }, BOUNDS_SAVE_DELAY_MS)
  }

  return {
    schedule,
    freeze(disposition: 'hold' | 'save' | 'discard', event?: Event): void {
      if (disposed || event?.defaultPrevented) {
        return
      }
      frozen = true
      cancelTimer()
      // App quit can still be vetoed. A confirmed close owns the final save.
      if (disposition === 'hold') {
        return
      }
      const shouldSave = pending && disposition === 'save'
      pending = false
      if (shouldSave) {
        persistBounds()
      }
    },
    resume(): void {
      frozen = false
      if (pending) {
        schedule()
      }
    },
    isFrozen(): boolean {
      return frozen
    },
    dispose(): void {
      disposed = true
      pending = false
      cancelTimer()
    }
  }
}
