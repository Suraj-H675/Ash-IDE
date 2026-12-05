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
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (const name of ['project', 'profile']) fs.mkdirSync(path.join(root, name), { mode: 0o700 })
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
