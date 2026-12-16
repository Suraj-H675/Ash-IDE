// @vitest-environment happy-dom

import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/dialog'
import { parseExecutionHostId } from '../../../../../../shared/execution-host'
import type { NestedRepoScanResult } from '../../../../../../shared/project-group-types'
import { AddRepoLocalStartStep } from './AddRepoStartSteps'
import { routeAddRepoBrowse } from './add-repo-browse-authority'
import { useAddRepoLocalFolderFlow } from './useAddRepoLocalFolderFlow'

const { errorToast } = vi.hoisted(() => ({ errorToast: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: errorToast } }))
vi.mock('@/lib/telemetry', () => ({ track: vi.fn() }))

const folder = '/fixture/plain-folder'
const folderScan: NestedRepoScanResult = {
  selectedPath: folder,
  selectedPathKind: 'non_git_folder',
  repos: [],
  truncated: false,
  timedOut: false,
  stopped: false,
  durationMs: 0,
  maxDepth: 2,
  maxRepos: 10,
  timeoutMs: 1000
}

function mountLocalBrowse(
  pickFolders: () => Promise<string[]>,
  offerWslHost?: Parameters<typeof useAddRepoLocalFolderFlow>[0]['offerWslHost']
) {
  vi.stubGlobal('api', { repos: { pickFolders } })
  const openModal = vi.fn()
  const closeModal = vi.fn()
  const scanNestedRepos = vi.fn().mockResolvedValue(folderScan)
  const addRepoPath = vi.fn()
  const browseRuntime = vi.fn()
  const noop = () => {}
  let settled: Promise<string> | undefined

  function Fixture() {
    const [isOpen, setOpen] = useState(true)
    const [isAdding, setIsAdding] = useState(false)
    const [addProjectBusyLabel, setAddProjectBusyLabel] = useState<string | null>(null)
    const flow = useAddRepoLocalFolderFlow({
      isOpen,
      droppedLocalPath: '',
      activeRuntimeEnvironmentId: null,
      addRepoPath,
      openModal,
      closeModal,
      fetchWorktrees: vi.fn(),
      scanNestedRepos,
      setActiveNestedScanId: noop,
      setNestedScanInProgress: noop,
      showNestedRepoReview: noop,
      onGitRepoReady: vi.fn(),
      setIsAdding,
      setAddProjectBusyLabel,
      offerWslHost
    })
    return (
      <>
        <button
          type="button"
          onClick={() => {
            flow.resetLocalFolderFlow()
            setIsAdding(false)
            setAddProjectBusyLabel(null)
            setOpen(!isOpen)
          }}
        >
          {isOpen ? 'Close fixture' : 'Reopen fixture'}
        </button>
        {isOpen ? (
          <Dialog open>
            <AddRepoLocalStartStep
              repoCount={0}
              isAdding={isAdding}
              addProjectBusyLabel={addProjectBusyLabel}
              nestedScanInProgress={false}
              nestedScanId={null}
              onBrowse={() =>
                routeAddRepoBrowse(parseExecutionHostId('local'), {
                  browseLocal: () => {
                    // Observe rejection without leaving an unhandled Promise in the test runner.
                    settled = flow.handleBrowse().then(
                      () => 'resolved',
                      () => 'rejected'
                    )
                  },
                  browseRuntime
                })
              }
              onOpenCloneStep={noop}
              onOpenRemoteStep={noop}
              onOpenCreateStep={noop}
              onStopNestedScan={noop}
            />
          </Dialog>
        ) : null}
      </>
    )
  }

  render(<Fixture />)
  const browse = () => screen.getByRole<HTMLButtonElement>('button', { name: /Browse folder/ })
  return { browse, settled: () => settled, openModal, closeModal, scanNestedRepos, addRepoPath }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('shows a failed local picker and allows a fresh Browse without adding an unconfirmed folder', async () => {
  const failed = Promise.withResolvers<string[]>()
  const pickFolders = vi.fn().mockReturnValueOnce(failed.promise).mockResolvedValueOnce([folder])
  const ui = mountLocalBrowse(pickFolders)
  fireEvent.click(ui.browse())
  expect(ui.browse().disabled).toBe(true)
  await act(async () => {
    failed.reject(new Error('fixture native dialog failure'))
    await ui.settled()
  })

  expect(errorToast).toHaveBeenCalledExactlyOnceWith('Could not open the folder picker. Try again.')
  await expect(ui.settled()).resolves.toBe('resolved')
  expect(ui.browse().disabled).toBe(false)
  expect(ui.scanNestedRepos).not.toHaveBeenCalled()
  expect(ui.openModal).not.toHaveBeenCalled()
  expect(ui.closeModal).not.toHaveBeenCalled()

  await act(async () => {
    fireEvent.click(ui.browse())
    await ui.settled()
  })
  expect(pickFolders).toHaveBeenCalledTimes(2)
  expect(ui.scanNestedRepos).toHaveBeenCalledExactlyOnceWith(folder, undefined, expect.any(Object))
  expect(ui.openModal).toHaveBeenCalledExactlyOnceWith('confirm-non-git-folder', {
    folderPath: folder
  })
  expect(ui.addRepoPath).not.toHaveBeenCalled()
})

it('treats a native picker cancellation as a quiet no-op', async () => {
  const ui = mountLocalBrowse(vi.fn().mockResolvedValue([]))
  await act(async () => {
    fireEvent.click(ui.browse())
    await ui.settled()
  })
  expect(errorToast).not.toHaveBeenCalled()
  expect(ui.browse().disabled).toBe(false)
  expect(ui.scanNestedRepos).not.toHaveBeenCalled()
  expect(ui.closeModal).not.toHaveBeenCalled()
})

it('does not announce a retired picker failure in a newly opened Add Project dialog', async () => {
  const pending = Promise.withResolvers<string[]>()
  const ui = mountLocalBrowse(vi.fn().mockReturnValueOnce(pending.promise))
  fireEvent.click(ui.browse())
  fireEvent.click(screen.getByRole('button', { name: 'Close fixture' }))
  fireEvent.click(screen.getByRole('button', { name: 'Reopen fixture' }))
  await act(async () => {
    pending.reject(new Error('fixture retired dialog'))
    await ui.settled()
  })
  await expect(ui.settled()).resolves.toBe('resolved')
  expect(errorToast).not.toHaveBeenCalled()
  expect(ui.browse().disabled).toBe(false)
  expect(ui.scanNestedRepos).not.toHaveBeenCalled()
})

it('preserves the existing host offer before a single local-picker path is scanned', async () => {
  const offerWslHost = vi.fn(() => true)
  const ui = mountLocalBrowse(vi.fn().mockResolvedValue([folder]), offerWslHost)
  await act(async () => {
    fireEvent.click(ui.browse())
    await ui.settled()
  })
  expect(offerWslHost).toHaveBeenCalledExactlyOnceWith(folder, 'local_folder_picker')
  expect(ui.scanNestedRepos).not.toHaveBeenCalled()
  expect(ui.addRepoPath).not.toHaveBeenCalled()
  expect(errorToast).not.toHaveBeenCalled()
  expect(ui.browse().disabled).toBe(false)
})
