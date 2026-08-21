import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeLayout, LAYOUT_SIZE } from '../src/layout/pack.js'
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

test('every node lies inside its parent circle; siblings do not overlap', () => {
  const nodes = computeLayout(FIXTURE)
  const byPath = new Map(nodes.map((n) => [n.path, n]))
  const parentOf = (p: string) => byPath.get(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')!
  for (const n of nodes) {
    if (n.path === '') continue
    const parent = parentOf(n.path)
    const d = Math.hypot(n.x - parent.x, n.y - parent.y)
    assert.ok(d + n.r <= parent.r + 1e-6, `${n.path} escapes ${parent.path || '<root>'}`)
  }
  for (const a of nodes)
    for (const b of nodes) {
      if (a.path >= b.path) continue
      const sameParent = parentOf(a.path)?.path === parentOf(b.path)?.path
      if (!sameParent || a.path === '' || b.path === '') continue
      const d = Math.hypot(a.x - b.x, a.y - b.y)
      assert.ok(d + 1e-6 >= a.r + b.r, `${a.path} overlaps ${b.path}`)
    }
})

test('bigger files get bigger circles', () => {
  const nodes = computeLayout(FIXTURE)
  const byPath = new Map(nodes.map((n) => [n.path, n]))
  assert.ok(byPath.get('src/ui/index.html')!.r > byPath.get('package.json')!.r)
  assert.ok(byPath.get('src/adapters/claude/parse.ts')!.r > byPath.get('src/adapters/claude/index.ts')!.r)
})

test('a change in one subtree preserves a sibling subtree\'s internal arrangement', () => {
  const before = computeLayout(FIXTURE)
  const after = computeLayout([...FIXTURE, f('test/layout.test.ts', 3000), f('test/imports.test.ts', 2500)])

  // src/'s children keep the same arrangement relative to src/'s own frame
  const frame = (nodes: typeof before, dirPath: string) => {
    const byPath = new Map(nodes.map((n) => [n.path, n]))
    const dir = byPath.get(dirPath)!
    return nodes
      .filter((n) => n.path.startsWith(dirPath + '/'))
      .map((n) => ({
        path: n.path,
        dx: (n.x - dir.x) / dir.r,
        dy: (n.y - dir.y) / dir.r,
        rr: n.r / dir.r,
      }))
  }
  const beforeFrame = frame(before, 'src')
  const afterFrame = frame(after, 'src')
  assert.equal(beforeFrame.length, afterFrame.length)
  for (let i = 0; i < beforeFrame.length; i++) {
    const b = beforeFrame[i]!
    const a = afterFrame[i]!
    assert.equal(a.path, b.path)
    assert.ok(Math.abs(a.dx - b.dx) < 0.01, `${b.path} dx drifted: ${b.dx} → ${a.dx}`)
    assert.ok(Math.abs(a.dy - b.dy) < 0.01, `${b.path} dy drifted: ${b.dy} → ${a.dy}`)
    assert.ok(Math.abs(a.rr - b.rr) < 0.01, `${b.path} radius ratio drifted`)
  }
})

test('growing a file does not reshuffle sibling order (name-sorted, not size-sorted)', () => {
  const grown = FIXTURE.map((e) => (e.path === 'src/store.ts' ? { ...e, size: 50_000 } : e))
  const before = computeLayout(FIXTURE)
  const after = computeLayout(grown)
  // all paths still present, none dropped or added
  assert.deepEqual(after.map((n) => n.path), before.map((n) => n.path))
})

test('layout fits the canvas and root is centered', () => {
  const nodes = computeLayout(FIXTURE)
  const root = nodes.find((n) => n.path === '')!
  assert.equal(root.x, LAYOUT_SIZE / 2)
  assert.equal(root.y, LAYOUT_SIZE / 2)
  assert.ok(root.r <= LAYOUT_SIZE / 2 + 1e-6)
})

test('empty file list yields just a root', () => {
  const nodes = computeLayout([])
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0]!.path, '')
})
