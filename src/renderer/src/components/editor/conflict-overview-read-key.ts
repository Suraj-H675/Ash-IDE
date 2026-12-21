// Why: a read-only overview with no backing tab must not seed the writable tab's disk baseline.
const PREFIX = '\0conflict-overview\0'

export function conflictOverviewReadKey(reviewId: string, filePath: string): string {
  return `${PREFIX}${reviewId}\0${filePath}`
}

export function conflictOverviewReadOwnerId(key: string): string | null {
  if (!key.startsWith(PREFIX)) {
    return null
  }
  const end = key.indexOf('\0', PREFIX.length)
  return end > PREFIX.length ? key.slice(PREFIX.length, end) : null
}
