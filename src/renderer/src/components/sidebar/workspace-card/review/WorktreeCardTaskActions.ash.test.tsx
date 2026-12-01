// @vitest-environment happy-dom
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { WorktreeCardTaskActions } from './WorktreeCardTaskDetailSection'

vi.mock('../surface/WorktreeCardRowActionsMenu', () => ({
  WorktreeCardRowActionsMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenuItem: ({ children }: { children: ReactNode }) => <button>{children}</button>
}))

afterEach(() => vi.unstubAllGlobals())

it.each(['linear', 'jira'] as const)(
  'keeps only URL and copy actions for stored %s references',
  (provider) => {
    vi.stubGlobal('window', { location: { pathname: '/index.html' } })
    const html = renderToStaticMarkup(
      <WorktreeCardTaskActions
        item={{
          provider,
          type: 'issue',
          number: 0,
          identifier: 'TEST-1',
          url: 'https://example.invalid/issue'
        }}
        url="https://example.invalid/issue"
        isCardTask
        actions={{
          onOpenGitHubIssueInOrca: vi.fn(),
          onOpenIssueInBrowser: vi.fn(),
          onCopyLink: vi.fn(),
          onEditIssue: vi.fn()
        }}
        onOpenChange={vi.fn()}
      />
    )
    expect(html.match(/Open in Ash browser/g)).toHaveLength(1)
    expect(html).not.toContain('>Open in Ash</button>')
    expect(html).toContain('Copy link')
    expect(html).not.toContain('Edit issue')
  }
)

it('retains code-host issue detail, URL, edit and copy actions', () => {
  vi.stubGlobal('window', { location: { pathname: '/index.html' } })
  const html = renderToStaticMarkup(
    <WorktreeCardTaskActions
      item={{ provider: 'github', type: 'issue', number: 1, url: 'https://example.invalid/issue' }}
      url="https://example.invalid/issue"
      isCardTask
      actions={{
        onOpenGitHubIssueInOrca: vi.fn(),
        onOpenIssueInBrowser: vi.fn(),
        onCopyLink: vi.fn(),
        onEditIssue: vi.fn()
      }}
      onOpenChange={vi.fn()}
    />
  )
  expect(html.match(/Open in Ash browser/g)).toHaveLength(1)
  expect(html).toContain('>Open in Ash</button>')
  expect(html).toContain('Copy link')
  expect(html).toContain('Edit issue')
})
