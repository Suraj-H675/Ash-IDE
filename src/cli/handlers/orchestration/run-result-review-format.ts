import type { RunResultReview } from '../../../shared/orchestration-run-result'

// JSON quoting protects newlines, terminal control sequences, and ambiguous leading spaces.
// JSON does not escape C1 or bidi formatting characters, which can also misrepresent a path.
export const escapeRunReviewControls = (text: string): string =>
  text.replace(
    /[\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  )

const quoted = (text: string): string => escapeRunReviewControls(JSON.stringify(text))

export function formatRunResultReview(result: RunResultReview): string {
  if (result.status === 'report-only') {
    return [
      `No integration proposal for Run ${quoted(result.runId)}.`,
      result.reason,
      'No Git changes were made.'
    ].join('\n')
  }
  return [
    `Verified reported result for Run ${quoted(result.runId)} (review only).`,
    `Destination: ${quoted(result.destination.worktreeId)} ${quoted(
      result.destination.branch
    )} at ${result.destination.oid}`,
    `Fast-forward result: ${result.tip}`,
    'Reported worker commits:',
    ...result.results.map(
      (worker) => `  ${quoted(worker.dispatchId)} ${worker.oid} in ${quoted(worker.worktreeId)}`
    ),
    result.paths.length
      ? 'Paths changed by this result:'
      : 'No file content differs at these commit tips.',
    ...result.paths.map((path) => `  ${quoted(path)}`),
    'No Git changes were made.'
  ].join('\n')
}
