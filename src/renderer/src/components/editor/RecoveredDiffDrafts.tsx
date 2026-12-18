import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog'
import { useState } from 'react'
import { translate } from '@/i18n/i18n'
import { isLocalDiffDraftClient } from '@/lib/local-diff-draft-checkout'
import { useAppStore } from '@/store'
import type { LocalUnstagedDiffDraft } from '../../../../shared/workspace-session/workspace-session-state-types'

function RecoveryCopy({ draft }: { draft: LocalUnstagedDiffDraft }): React.JSX.Element {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle')
  const copyText = async (): Promise<void> => {
    try {
      await window.api.ui.writeClipboardText(draft.dirtyDraftContent)
      setStatus('copied')
    } catch {
      setStatus('error')
    }
  }
  return (
    <li className="space-y-2 rounded-md border border-border p-3">
      <label className="block break-all text-sm">
        {draft.filePath}
        <textarea
          className="mt-1 block w-full resize-y rounded-md border border-border bg-background p-2 font-mono text-sm"
          rows={5}
          readOnly
          spellCheck={false}
          value={draft.dirtyDraftContent}
        />
      </label>
      <Button type="button" size="sm" variant="outline" onClick={() => void copyText()}>
        {status === 'copied'
          ? translate('editor.diffRecovery.copied', 'Copied')
          : translate('editor.diffRecovery.copy', 'Copy draft')}
      </Button>
      {status === 'error' && (
        <span role="status" className="ml-2 text-sm text-muted-foreground">
          {translate(
            'editor.diffRecovery.copyFailed',
            'Could not copy. Select the text to copy it.'
          )}
        </span>
      )}
    </li>
  )
}

/** Copies are profile-local and accessible even with no active or matching workspace. */
export function RecoveredDiffDrafts(): React.JSX.Element | null {
  const draftsByOrigin = useAppStore((state) => state.parkedLocalUnstagedDiffDrafts)
  if (!isLocalDiffDraftClient() || !draftsByOrigin) {
    return null
  }

  const drafts = Object.values(draftsByOrigin).flat()
  if (drafts.length === 0) {
    return null
  }

  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-border bg-background px-3 py-1.5 text-sm">
      <span>
        {translate('editor.diffRecovery.available', 'Unsaved Changes drafts are available.')}
      </span>
      <Dialog>
        <DialogTrigger asChild>
          <Button type="button" size="sm" variant="outline">
            {translate('editor.diffRecovery.review', 'Review recovered drafts')}
          </Button>
        </DialogTrigger>
        <DialogContent className="scrollbar-sleek max-h-[80vh] max-w-2xl overflow-auto">
          <DialogHeader>
            <DialogTitle>
              {translate('editor.diffRecovery.title', 'Recovered Changes drafts')}
            </DialogTitle>
            <DialogDescription>
              {translate(
                'editor.diffRecovery.description',
                'These are local copies. The paths show where the text came from; copying a draft does not reopen or write any file.'
              )}
            </DialogDescription>
          </DialogHeader>
          <ol
            className="space-y-3"
            aria-label={translate('editor.diffRecovery.copies', 'Recovered copies')}
          >
            {drafts.map((draft, index) => (
              // Parked rows are append-only, so this disambiguates identical historical paths without using draft text as a key.
              <RecoveryCopy key={`${draft.filePath}:${index}`} draft={draft} />
            ))}
          </ol>
        </DialogContent>
      </Dialog>
    </div>
  )
}
