import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'

export async function readLocalProjectFolderSelection(
  isCurrent: () => boolean,
  offerWslHost?: (path: string, source: 'local_folder_picker') => boolean
): Promise<string[]> {
  let paths: string[]
  try {
    paths = await window.api.repos.pickFolders()
  } catch {
    if (isCurrent()) {
      toast.error(
        translate(
          'auto.components.sidebar.useAddRepoLocalFolderFlow.folderPickerFailed',
          'Could not open the folder picker. Try again.'
        )
      )
    }
    return []
  }
  if (!isCurrent() || (paths.length === 1 && offerWslHost?.(paths[0], 'local_folder_picker'))) {
    return []
  }
  return paths
}
