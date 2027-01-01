// @vitest-environment happy-dom
import { useState } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentSurfaceStep } from './AgentSurfaceStep'
import type { AgentSurface } from './use-onboarding-flow-types'

afterEach(cleanup)

it('shows an explicitly illustrative Windows terminal and retains the chat preview', () => {
  render(<AgentSurfaceStep agentSurface="chat" onSelect={vi.fn()} />)
  const terminal = screen.getByRole('radio', { name: /^Terminal/ })
  expect(terminal.textContent).toContain('PowerShell — Codex (example)')
  expect(terminal.textContent).toContain('PS> codex')
  expect(terminal.textContent).toContain('Edited src/api.ts')
  expect(terminal.textContent).toContain('1 addition, 1 removal')
  expect(terminal.textContent).not.toMatch(/zsh|claude/i)
  const title = within(terminal).getByText('PowerShell — Codex (example)')
  expect(title.closest('[aria-hidden="true"]')).not.toBeNull()

  const chat = screen.getByRole('radio', { name: /^Chat UI/ })
  expect(chat.textContent).toContain('Add retry to fetchUser')
  expect(chat.textContent).toContain('Failed requests now retry up to 3 times.')
  expect(chat.getAttribute('aria-checked')).toBe('true')
})

it('preserves actual keyboard and pointer choices and the no-chat-agent warning', async () => {
  const user = userEvent.setup()
  const selected = vi.fn()
  function Fixture() {
    const [surface, setSurface] = useState<AgentSurface>('chat')
    return (
      <AgentSurfaceStep
        agentSurface={surface}
        noChatAgentDetected
        onSelect={(next) => {
          selected(next)
          setSurface(next)
        }}
      />
    )
  }

  render(<Fixture />)
  const chat = screen.getByRole('radio', { name: /^Chat UI/ })
  const terminal = screen.getByRole('radio', { name: /^Terminal/ })
  expect(chat.textContent).toContain('None of your detected agents work in Chat UI.')
  await user.tab()
  expect(document.activeElement).toBe(chat)
  await user.keyboard('{ArrowRight}')
  expect(document.activeElement).toBe(terminal)
  await user.keyboard(' ')
  expect(terminal.getAttribute('aria-checked')).toBe('true')
  expect(selected).toHaveBeenLastCalledWith('terminal')

  await user.click(chat)
  expect(chat.getAttribute('aria-checked')).toBe('true')
  expect(selected.mock.calls).toEqual([['terminal'], ['chat']])
})
