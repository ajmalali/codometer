import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeLayout, LAYOUT_SIZE } from '../src/layout/treemap.js'
import type { FileEntry } from '../src/index/types.js'

const f = (path: string, size = 100): FileEntry => ({ path, size, lang: null })

const FIXTURE: FileEntry[] = [
  f('src/cli.ts', 2000),
  f('src/server.ts', 3500),
  f('src/store.ts', 1800),
  f('src/adapters/fsgit.ts', 4200),
  f('src/adapters/claude/index.ts', 3100),
  f('src/adapters/claude/parse.ts', 5200),
  f('src/ui/index.html', 9000),
  f('test/parse.test.ts', 2600),
  f('package.json', 800),
  f('README.md', 1200),
]

test('layout is deterministic: same input, identical output', () => {
  const a = computeLayout(FIXTURE)
  const b = computeLayout(FIXTURE)
  assert.deepEqual(a, b)
})

test('layout is input-order independent', () => {
  const shuffled = [...FIXTURE].reverse()
  const rotated = [...FIXTURE.slice(3), ...FIXTURE.slice(0, 3)]
  assert.deepEqual(computeLayout(shuffled), computeLayout(FIXTURE))
  assert.deepEqual(computeLayout(rotated), computeLayout(FIXTURE))
})

test('every node lies inside its parent rect; siblings do not overlap', () => {
  const nodes = computeLayout(FIXTURE)
  const byPath = new Map(nodes.map((n) => [n.path, n]))
  const parentOf = (p: string) => byPath.get(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')!
  const EPS = 1e-6
  for (const n of nodes) {
    if (n.path === '') continue
    const parent = parentOf(n.path)
    assert.ok(n.x >= parent.x - EPS, `${n.path} escapes ${parent.path || '<root>'} (left)`)
    assert.ok(n.y >= parent.y - EPS, `${n.path} escapes ${parent.path || '<root>'} (top)`)
    assert.ok(n.x + n.w <= parent.x + parent.w + EPS, `${n.path} escapes (right)`)
    assert.ok(n.y + n.h <= parent.y + parent.h + EPS, `${n.path} escapes (bottom)`)
  }
  for (const a of nodes)
    for (const b of nodes) {
      if (a.path >= b.path || a.path === '' || b.path === '') continue
      const sameParent = parentOf(a.path)?.path === parentOf(b.path)?.path
      if (!sameParent) continue
      const separated =
        a.x + a.w <= b.x + EPS ||
        b.x + b.w <= a.x + EPS ||
        a.y + a.h <= b.y + EPS ||
        b.y + b.h <= a.y + EPS
      assert.ok(separated, `${a.path} overlaps ${b.path}`)
    }
})

test('bigger files get bigger rectangles', () => {
  const nodes = computeLayout(FIXTURE)
  const area = (p: string) => {
    const n = nodes.find((x) => x.path === p)!
    return n.w * n.h
  }
  assert.ok(area('src/ui/index.html') > area('package.json'))
  assert.ok(area('src/adapters/claude/parse.ts') > area('src/adapters/claude/index.ts'))
})

test('growing a file does not add or drop paths (name-sorted, not size-sorted)', () => {
  const grown = FIXTURE.map((e) => (e.path === 'src/store.ts' ? { ...e, size: 50_000 } : e))
  const before = computeLayout(FIXTURE)
  const after = computeLayout(grown)
  assert.deepEqual(after.map((n) => n.path), before.map((n) => n.path))
})

test('layout fills the canvas and nodes carry categories', () => {
  const nodes = computeLayout(FIXTURE)
  const root = nodes.find((n) => n.path === '')!
  assert.equal(root.x, 0)
  assert.equal(root.y, 0)
  assert.equal(root.w, LAYOUT_SIZE)
  assert.equal(root.h, LAYOUT_SIZE)
  const byPath = new Map(nodes.map((n) => [n.path, n]))
  assert.equal(byPath.get('src/cli.ts')!.category, 'source')
  assert.equal(byPath.get('test/parse.test.ts')!.category, 'test')
  assert.equal(byPath.get('README.md')!.category, 'docs')
  assert.equal(byPath.get('package.json')!.category, 'config')
})

test('hidden/ignored flags propagate from file entries to layout nodes', () => {
  const files: FileEntry[] = [
    { ...f('src/main.ts'), },
    { ...f('.github/workflows/ci.yml'), hidden: true },
    { ...f('secrets.env'), ignored: true },
  ]
  const nodes = computeLayout(files)
  const byPath = new Map(nodes.map((n) => [n.path, n]))
  assert.equal(byPath.get('src/main.ts')!.hidden, undefined)
  assert.equal(byPath.get('.github')!.hidden, true) // dir inferred from dot segment
  assert.equal(byPath.get('.github/workflows/ci.yml')!.hidden, true)
  assert.equal(byPath.get('secrets.env')!.ignored, true)
})

test('empty file list yields just a root', () => {
  const nodes = computeLayout([])
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0]!.path, '')
})
