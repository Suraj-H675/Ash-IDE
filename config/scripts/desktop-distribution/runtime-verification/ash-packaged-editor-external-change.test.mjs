import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'vitest'
import fixture from './ash-packaged-editor-external-change.cjs'

const { requireFixture, seed, versions, externalWrite, assertProtected } = fixture

test('ED-04 fixture preparation and failure detection (no Electron)', async ({
  onTestFinished
}) => {
  const root = fs.mkdtempSync('/var/tmp/ashx11.')
  const previousRoot = process.env.ASH_TEST_PRIVATE_ROOT
  const previousProfile = process.env.ASH_USER_DATA_PATH
  process.env.ASH_TEST_PRIVATE_ROOT = '/var/tmp'
  process.env.ASH_USER_DATA_PATH = path.join(root, 'profile')
  onTestFinished(() => {
    for (const [key, value] of [
      ['ASH_TEST_PRIVATE_ROOT', previousRoot],
      ['ASH_USER_DATA_PATH', previousProfile]
    ]) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (const name of ['project', 'profile']) {
    fs.mkdirSync(path.join(root, name), { mode: 0o700 })
  }
  assert.throws(() => requireFixture(root), /ENOENT/)
  fs.writeFileSync(path.join(root, '.ash-desktop-lifecycle-fixture'), 'test', { mode: 0o600 })
  const file = requireFixture(root)
  process.env.ASH_USER_DATA_PATH = '/not-the-fixture'
  assert.throws(() => requireFixture(root))
  process.env.ASH_USER_DATA_PATH = path.join(root, 'profile')
  const defaults = path.join(root, 'private-settings-defaults.cjs')
  fs.writeFileSync(
    defaults,
    'exports.getDefaultPersistedState = () => ({settings:{editorAutoSave:false, editorAutoSaveDelayMs:1000}})'
  )
  seed(root, defaults)
  const state = JSON.parse(
    fs.readFileSync(path.join(root, 'profile/profiles/local-default/orca-data.json'), 'utf8')
  )
  assert.deepEqual(state.settings, { editorAutoSave: true, editorAutoSaveDelayMs: 4000 })
  assert.equal(fs.readFileSync(file, 'utf8'), versions.initial)
  assert.throws(() => seed(root, defaults), /profile must be fresh/)
  externalWrite(file, versions.initial, versions.external)
  assert.equal(fs.readFileSync(file, 'utf8'), versions.external)
  assert.throws(() => externalWrite(file, versions.initial, versions.latest), /disk changed/)
  await assertProtected(file, versions.external, async () => {}, 0)
  await assert.rejects(
    assertProtected(
      file,
      versions.external,
      async () => {
        throw new Error('draft lost')
      },
      0
    ),
    /draft lost/
  )
  await assert.rejects(
    assertProtected(
      file,
      versions.external,
      async () => {
        fs.writeFileSync(file, versions.draft)
      },
      0
    ),
    /autosave overwrote/
  )
  await assert.rejects(
    assertProtected(file, versions.external, async () => {}, 0),
    /autosave overwrote/
  )
  const symlink = path.join(root, 'project', 'symlink.txt')
  fs.symlinkSync(file, symlink)
  assert.throws(() => externalWrite(symlink, versions.draft, versions.latest), /ELOOP/)
  assert.equal(fs.readFileSync(file, 'utf8'), versions.draft)
})

// This adapter executes the driver's selectors against synthetic DOM, without
// a browser, CDP, runtime client, file activation, or any filesystem edit.
function syntheticSidebar(document, ids) {
  const visible = (element) => !element.closest('[hidden]')
  const query = (element, selector) =>
    [...element.querySelectorAll(selector.replaceAll(':visible', ''))].filter(
      (match) => !selector.includes(':visible') || visible(match)
    )
  const sidebar = document.createElement('div')
  sidebar.setAttribute('data-worktree-sidebar', '')
  for (const id of ids) {
    const row = document.createElement('div')
    row.setAttribute('role', 'option')
    row.setAttribute('data-worktree-id', id)
    const card = document.createElement('div')
    card.setAttribute('data-worktree-card-surface', 'true')
    card.textContent = 'main'
    row.append(card)
    sidebar.append(row)
  }
  document.body.append(sidebar)
  const clicked = []
  function locator(find) {
    const unique = () => {
      const elements = find()
      assert.equal(elements.length, 1, 'strict locator')
      return elements[0]
    }
    return {
      count: async () => find().length,
      isVisible: async () => find().some(visible),
      filter: ({ has }) =>
        locator(() => find().filter((el) => has.some((child) => el.contains(child)))),
      locator: (selector) =>
        locator(() =>
          find().flatMap((el) =>
            selector === 'xpath=self::*[@data-worktree-card-active]'
              ? el.hasAttribute('data-worktree-card-active')
                ? [el]
                : []
              : query(el, selector)
          )
        ),
      waitFor: async () => assert.ok(find().length, 'missing visible card'),
      getAttribute: async (name) => unique().getAttribute(name),
      evaluate: async (fn, arg) => fn(unique(), arg),
      click: async () => {
        const el = unique()
        clicked.push(el.closest('[data-worktree-id]').getAttribute('data-worktree-id'))
        el.setAttribute('data-worktree-card-active', 'primary')
        el.closest('[data-worktree-id]').setAttribute('aria-current', 'page')
      }
    }
  }
  const page = {
    locator: (selector) => locator(() => query(document, selector)),
    getByText: (text) =>
      [...document.querySelectorAll('*')].filter((el) => el.textContent === text),
    getByRole: () => ({ isVisible: async () => false })
  }
  return { page, clicked }
}

const targetId = 'fixture-repo::/synthetic/project'
const otherId = 'other-repo::/synthetic/other'

test('Git card selection uses worktree identity, not its branch label', async ({
  onTestFinished
}) => {
  const { Window } = await import('happy-dom')
  const window = new Window()
  onTestFinished(() => window.happyDOM.close())
  const { page, clicked } = syntheticSidebar(window.document, [otherId, targetId])
  const edits = []
  await fixture.selectDisposableWorktreeCard(page, targetId, 0)
  edits.push(targetId)
  assert.deepEqual(clicked, [targetId])
  assert.deepEqual(edits, [targetId])
})

for (const { ids, message } of [
  { ids: [otherId], message: /missing disposable worktree card/ },
  { ids: [targetId, otherId, targetId], message: /ambiguous disposable worktree identity/ }
]) {
  test(`Git card selection fails closed: ${message}`, async ({ onTestFinished }) => {
    const { Window } = await import('happy-dom')
    const window = new Window()
    onTestFinished(() => window.happyDOM.close())
    const { page, clicked } = syntheticSidebar(window.document, ids)
    const edits = []
    await assert.rejects(async () => {
      await fixture.selectDisposableWorktreeCard(page, targetId, 0)
      edits.push(targetId)
    }, message)
    assert.deepEqual(clicked, [])
    assert.deepEqual(edits, [])
  })
}

test('hidden duplicate identity fails before selection', async ({ onTestFinished }) => {
  const { Window } = await import('happy-dom')
  const window = new Window()
  onTestFinished(() => window.happyDOM.close())
  const { page, clicked } = syntheticSidebar(window.document, [targetId, targetId])
  window.document.querySelectorAll('[role="option"]')[1].hidden = true
  await assert.rejects(fixture.selectDisposableWorktreeCard(page, targetId, 0), /ambiguous/)
  assert.deepEqual(clicked, [])
})

test('nested foreign card cannot satisfy the requested row', async ({ onTestFinished }) => {
  const { Window } = await import('happy-dom')
  const window = new Window()
  onTestFinished(() => window.happyDOM.close())
  const { page, clicked } = syntheticSidebar(window.document, [targetId, otherId])
  const [target, other] = window.document.querySelectorAll('[role="option"]')
  target.firstElementChild.remove()
  target.append(other)
  await assert.rejects(fixture.selectDisposableWorktreeCard(page, targetId, 0), /missing/)
  assert.deepEqual(clicked, [])
})

test('activation response must confirm matching repository and worktree identity', () => {
  const valid = {
    ok: true,
    result: { activated: true, repoId: 'fixture-repo', worktreeId: targetId }
  }
  const registeredRepoId = 'fixture-repo'
  assert.equal(fixture.requireActivatedWorktreeId(valid, registeredRepoId), targetId)
  for (const result of [
    { ...valid.result, activated: false },
    { ...valid.result, worktreeId: undefined },
    { ...valid.result, worktreeId: otherId }
  ]) {
    assert.throws(() => fixture.requireActivatedWorktreeId({ ok: true, result }, registeredRepoId))
  }
})

test('activation of a different but internally consistent repo fails before UI actions', () => {
  const response = {
    ok: true,
    result: { activated: true, repoId: 'other-repo', worktreeId: otherId }
  }
  assert.throws(() => fixture.requireActivatedWorktreeId(response, 'fixture-repo'), /registered/)
})

test('folder registration is tied to the exact disposable project', () => {
  const project = '/synthetic/project'
  const repo = { id: 'fixture-repo', path: project, kind: 'folder' }
  const registration = (value) => ({ ok: true, result: { repo: value } })
  assert.equal(fixture.requireRegisteredRepoId(registration(repo), project), 'fixture-repo')
  for (const invalid of [
    { ...repo, id: '' },
    { ...repo, path: '/synthetic/another-project' },
    { ...repo, kind: 'git' }
  ]) {
    assert.throws(() => fixture.requireRegisteredRepoId(registration(invalid), project))
  }
  assert.throws(() => fixture.requireRegisteredRepoId({ ok: false }, project))
})

test('an already-active exact workspace with a secondary card is not clicked again', async ({
  onTestFinished
}) => {
  const { Window } = await import('happy-dom')
  const window = new Window()
  onTestFinished(() => window.happyDOM.close())
  const { page, clicked } = syntheticSidebar(window.document, [targetId])
  const row = window.document.querySelector('[role="option"]')
  row.setAttribute('aria-current', 'page')
  row.firstElementChild.setAttribute('data-worktree-card-active', 'secondary')
  await fixture.selectDisposableWorktreeCard(page, targetId, 0)
  assert.deepEqual(clicked, [])
})
