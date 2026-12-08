import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { findBrokenReadmeLinks } from './check-readme-local-links.mjs'

function withRepository(check) {
  const root = mkdtempSync(path.join(tmpdir(), 'ash-readme-links-'))
  try {
    execFileSync('git', ['init', '--quiet', root])
    writeFileSync(path.join(root, 'README.md'), '[License](LICENSE)\n')
    writeFileSync(path.join(root, 'LICENSE'), 'test input\n')
    execFileSync('git', ['add', '--', 'README.md', 'LICENSE'], { cwd: root })
    check(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('desktop README link contract', () => {
  it('checks the required desktop README without a translated directory', () => {
    withRepository((root) => {
      expect(findBrokenReadmeLinks(root)).toEqual([])
      writeFileSync(path.join(root, 'README.md'), '[Missing](missing.md)\n')
      expect(findBrokenReadmeLinks(root)).toEqual([
        { readme: 'README.md', target: 'missing.md', resolved: 'missing.md' }
      ])
      rmSync(path.join(root, 'README.md'))
      expect(() => findBrokenReadmeLinks(root)).toThrow(/ENOENT/)
    })
  })

  it('does not ignore a present but invalid translation directory', () => {
    withRepository((root) => {
      mkdirSync(path.join(root, 'docs'))
      writeFileSync(path.join(root, 'docs', 'readme'), 'not a directory')
      expect(() => findBrokenReadmeLinks(root)).toThrow(
        expect.objectContaining({ code: 'ENOTDIR' })
      )
    })
  })

  it('checks untracked translations before they are staged', () => {
    withRepository((root) => {
      mkdirSync(path.join(root, 'docs', 'readme'), { recursive: true })
      const relative = 'docs/readme/new.md'
      writeFileSync(path.join(root, relative), '[Missing](missing.md)\n')
      expect(findBrokenReadmeLinks(root)).toEqual([
        { readme: relative, target: 'missing.md', resolved: 'docs/readme/missing.md' }
      ])
    })
  })

  it('checks translated README files and rejects a missing tracked translation', () => {
    withRepository((root) => {
      mkdirSync(path.join(root, 'docs', 'readme'), { recursive: true })
      const relative = 'docs/readme/de.md'
      writeFileSync(path.join(root, relative), '[Missing](missing.md)\n')
      execFileSync('git', ['add', '--', relative], { cwd: root })
      expect(findBrokenReadmeLinks(root)).toEqual([
        { readme: relative, target: 'missing.md', resolved: 'docs/readme/missing.md' }
      ])
      rmSync(path.join(root, 'docs', 'readme'), { recursive: true })
      expect(() => findBrokenReadmeLinks(root)).toThrow(
        expect.objectContaining({ code: 'ENOENT', path: path.join(root, relative) })
      )
    })
  })
})
