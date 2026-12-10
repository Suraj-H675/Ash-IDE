import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { packagedSourceCommit } from './ash-packaged-source-commit.cjs'

let root, checkout, head
const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trimEnd()

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ash-source-commit-'))
  checkout = join(root, 'checkout')
  mkdirSync(checkout)
  git('init', '--quiet', '--template=')
  git('config', 'user.name', 'Package Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'core.hooksPath', join(root, 'no-hooks'))
  git('config', 'commit.gpgSign', 'false')
  writeFileSync(join(checkout, 'main.js'), 'export default 1\n')
  writeFileSync(join(checkout, '.gitignore'), 'dist/\n')
  git('add', '--', 'main.js', '.gitignore')
  git('commit', '--quiet', '-m', 'fixture')
  head = git('rev-parse', 'HEAD')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => vi.unstubAllEnvs())

it('returns the checkout commit even when called from elsewhere, but not an enclosing or mismatched commit', () => {
  mkdirSync(join(checkout, 'dist'))
  writeFileSync(join(checkout, 'dist', 'output.js'), 'compiled fixture')
  expect(packagedSourceCommit(checkout, checkout, head)).toBe(head)
  expect(packagedSourceCommit(checkout, checkout, '1'.repeat(40))).toBeNull()
  const nested = join(checkout, 'dist')
  expect(packagedSourceCommit(nested, nested, head)).toBeNull()
  expect(packagedSourceCommit(checkout, nested, head)).toBeNull()
  expect(packagedSourceCommit(root, root, head)).toBeNull()
})

it('refuses an untracked input even if Git normally hides it from status', () => {
  git('config', 'status.showUntrackedFiles', 'no')
  writeFileSync(join(checkout, 'new-module.js'), 'export default 2\n')
  expect(git('status', '--porcelain')).toBe('')
  expect(packagedSourceCommit(checkout, checkout, head)).toBeNull()
  git('add', '--', 'new-module.js')
  expect(packagedSourceCommit(checkout, checkout, head)).toBeNull()
})

it('refuses an unstaged tracked edit', () => {
  writeFileSync(join(checkout, 'main.js'), 'export default 3\n')
  expect(packagedSourceCommit(checkout, checkout, head)).toBeNull()
})

it.each(['GIT_DIR', 'GIT_INDEX_FILE'])(
  'declines an inherited Git checkout override: %s',
  (name) => {
    vi.stubEnv(name, join(checkout, name === 'GIT_DIR' ? '.git' : '.git/index'))
    expect(packagedSourceCommit(checkout, checkout, head)).toBeNull()
  }
)
