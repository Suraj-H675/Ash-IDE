import { getDiskBaselineSignature } from '../../../../../../shared/disk-baseline-signature'
import type { DiffContent, FileContent } from '../../editor-panel-content-types'

export type EditorDiskTextSnapshot = FileContent | Extract<DiffContent, { kind: 'text' }>

const signatures = new WeakMap<EditorDiskTextSnapshot, string>()

/** Reuse the signature of an immutable loader snapshot across input checks and renders. */
export function editorLoadedBaselineSignature(snapshot: EditorDiskTextSnapshot): string {
  let signature = signatures.get(snapshot)
  if (signature === undefined) {
    const text = 'kind' in snapshot ? snapshot.modifiedContent : snapshot.content
    signature = getDiskBaselineSignature(text)
    signatures.set(snapshot, signature)
  }
  return signature
}
