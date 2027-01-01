// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { TEST_REPO } from '@/store/slices/worktrees-slice-test-fixtures'
import { createGlobalSettingsFixture } from '../../../shared/global-settings-test-fixture'
import Landing from './Landing'

vi.mock('./landing-preflight-runtime', () => ({
  useLandingPreflightRuntime: () => ({ preflightIssues: [] })
}))

const sidebarGuidance = 'Drop a folder in the left sidebar, or choose Add project → Browse folder.'
const browseGuidance = 'Choose Add project → Browse folder to open a folder.'

beforeEach(() => {
  useAppStore.setState({
    repos: [],
    settings: createGlobalSettingsFixture(),
    sidebarOpen: true
  })
})

afterEach(() => {
  cleanup()
  useAppStore.setState(useAppStore.getInitialState(), true)
  vi.unstubAllGlobals()
})

it('names the expanded sidebar as the folder drop target and keeps the Add project action', () => {
  render(<Landing />)

  expect(screen.getByText(sidebarGuidance)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
  expect(useAppStore.getState().activeModal).toBe('add-repo')
})

it('replaces the sidebar hint with Browse folder when the sidebar is collapsed', () => {
  render(<Landing />)
  act(() => useAppStore.setState({ sidebarOpen: false }))

  expect(screen.queryByText(sidebarGuidance)).toBeNull()
  expect(screen.getByText(browseGuidance)).toBeTruthy()
})

it('keeps generic guidance when a server runtime is focused', () => {
  useAppStore.setState({
    settings: createGlobalSettingsFixture({ activeRuntimeEnvironmentId: 'remote-runtime' })
  })
  render(<Landing />)

  expect(screen.getByText('Add a project to get started.')).toBeTruthy()
  expect(screen.queryByText(sidebarGuidance)).toBeNull()
})

it('keeps generic guidance in the web client', () => {
  vi.stubGlobal('__ORCA_WEB_CLIENT__', true)
  render(<Landing />)

  expect(screen.getByText('Add a project to get started.')).toBeTruthy()
  expect(screen.queryByText(sidebarGuidance)).toBeNull()
})

it('keeps the existing workspace guidance when a project has already been added', () => {
  useAppStore.setState({ repos: [TEST_REPO] })
  render(<Landing />)

  expect(screen.getByText('Select a workspace from the sidebar to begin.')).toBeTruthy()
  expect(screen.queryByText(sidebarGuidance)).toBeNull()
})

it('emphasizes project admission first and workspace creation after a project exists', () => {
  render(<Landing />)

  const addProject = screen.getByRole('button', { name: 'Add project' })
  const createWorkspace = screen.getByRole('button', { name: 'Create workspace' })
  expect(addProject.getAttribute('data-variant')).toBe('default')
  expect(createWorkspace.getAttribute('data-variant')).toBe('outline')
  for (const action of [addProject, createWorkspace]) {
    expect(action.tabIndex).toBe(0)
    expect(action.classList.contains('focus-visible:ring-[3px]')).toBe(true)
    action.focus()
    expect(document.activeElement).toBe(action)
  }

  act(() => useAppStore.setState({ repos: [TEST_REPO] }))

  const createWorktree = screen.getByRole('button', { name: 'Create worktree' })
  expect(addProject.getAttribute('data-variant')).toBe('outline')
  expect(createWorktree.getAttribute('data-variant')).toBe('default')
  fireEvent.click(createWorktree)
  expect(useAppStore.getState().activeModal).toBe('new-workspace-composer')
})
