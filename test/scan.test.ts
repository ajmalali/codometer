import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanTree } from '../src/index/scan.js'

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'codometer-scan-'))
  const w = (rel: string, content = 'x') => {
    const abs = join(root, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  w('.gitignore', '*.log\nsecret.txt\n')
  w('app.ts')
  w('app.log')
  w('secret.txt')
  w('.env', 'KEY=1')
  w('.github/workflows/ci.yml')
  // nested repo with its own .gitignore — patterns apply relative to it
  w('packages/web/.gitignore', 'generated/\n!keep.log\n')
  w('packages/web/index.ts')
  w('packages/web/debug.log') // ignored by ROOT *.log
  w('packages/web/keep.log') // re-included by nested !keep.log
  w('packages/web/generated/out.js') // nested-ignored dir: pruned entirely
  // .git/info/exclude participates too
  mkdirSync(join(root, '.git', 'info'), { recursive: true })
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'excluded.txt\n')
  w('excluded.txt')
  // heavy dirs are never listed, toggle or not
  w('node_modules/pkg/big.js')
  w('dist/bundle.js')
  return root
}

test('scanTree: nested .gitignore, info/exclude, hidden + ignored flags', (t) => {
  const root = makeRepo()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = scanTree(root)
  const byPath = new Map(files.map((f) => [f.path, f]))

  // plain files: listed, unflagged
  assert.deepEqual(byPath.get('app.ts'), { path: 'app.ts', size: 1, lang: 'typescript' })
  assert.ok(byPath.has('packages/web/index.ts'))

  // root .gitignore flags matches, at any depth
  assert.equal(byPath.get('app.log')!.ignored, true)
  assert.equal(byPath.get('secret.txt')!.ignored, true)
  assert.equal(byPath.get('packages/web/debug.log')!.ignored, true)

  // nested .gitignore: re-include overrides the outer *.log
  assert.equal(byPath.get('packages/web/keep.log')!.ignored, undefined)
  // nested-ignored directories are pruned entirely
  assert.ok(!byPath.has('packages/web/generated/out.js'))

  // .git/info/exclude
  assert.equal(byPath.get('excluded.txt')!.ignored, true)

  // hidden: dot-prefixed entries and everything beneath them
  assert.equal(byPath.get('.env')!.hidden, true)
  assert.equal(byPath.get('.github/workflows/ci.yml')!.hidden, true)
  assert.equal(byPath.get('.gitignore')!.hidden, true)

  // heavy dirs never appear
  assert.ok(!files.some((f) => f.path.startsWith('node_modules/')))
  assert.ok(!files.some((f) => f.path.startsWith('dist/')))

  // deterministic: sorted by path
  const sorted = [...files.map((f) => f.path)].sort()
  assert.deepEqual(files.map((f) => f.path), sorted)
})
