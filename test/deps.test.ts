import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateDeps,
  computeOpenSet,
  frontierAtDepth,
  frontierOf,
  projectedPx,
} from '../src/deps/aggregate.js'
import type { LayoutNode } from '../src/layout/treemap.js'
import type { ImportEdge } from '../src/index/types.js'

function node(path: string, isDir: boolean, w = 100): LayoutNode {
  const depth = path === '' ? 0 : path.split('/').length
  return { path, name: path.split('/').pop() ?? '', isDir, depth, category: 'source', x: 0, y: 0, w, h: w }
}

/** Path-sorted like computeLayout output: parents precede children. */
const LAYOUT: LayoutNode[] = [
  node('', true),
  node('src', true, 400),
  node('src/index', true, 200),
  node('src/index/a.ts', false, 40),
  node('src/index/b.ts', false, 40),
  node('src/layout', true, 200),
  node('src/layout/c.ts', false, 40),
  node('ui', true, 300),
  node('ui/app.ts', false, 60),
].sort((a, b) => (a.path < b.path ? -1 : 1))

function edge(from: string, to: string | null, external = false): ImportEdge {
  return { from, specifier: to ?? 'x', to, external }
}

test('projectedPx scales linearly with world width and inversely with distance', () => {
  const fov = Math.PI / 2 // tan(fov/2) = 1
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !~ ${b}`)
  close(projectedPx(100, 500, fov, 1000), 100)
  close(projectedPx(200, 500, fov, 1000), 200)
  close(projectedPx(100, 1000, fov, 1000), 50)
})

test('computeOpenSet: root always open, children of closed dirs never open', () => {
  // Everything tiny → only the root is open.
  const open = computeOpenSet(LAYOUT, () => 10, new Set())
  assert.deepEqual([...open], [''])

  // src is big enough but its children are evaluated only because src opened;
  // ui stays closed, so nothing under it could open regardless of size.
  const open2 = computeOpenSet(LAYOUT, (n) => (n.path === 'src' || n.path.startsWith('src/') ? 200 : 10), new Set())
  assert.ok(open2.has('src'))
  assert.ok(open2.has('src/index'))
  assert.ok(!open2.has('ui'))
})

test('computeOpenSet: hysteresis holds open dirs above closePx, requires openPx to newly open', () => {
  const px = (n: LayoutNode) => (n.path === 'src' ? 140 : 10) // between closePx 120 and openPx 160
  const fromClosed = computeOpenSet(LAYOUT, px, new Set())
  assert.ok(!fromClosed.has('src'), 'closed dir needs openPx to open')
  const fromOpen = computeOpenSet(LAYOUT, px, new Set(['src']))
  assert.ok(fromOpen.has('src'), 'open dir stays open down to closePx')
})

test('frontierOf maps nodes under a closed dir to that dir, open chains to themselves', () => {
  const open = new Set(['', 'src']) // src open; src/index, src/layout, ui closed
  const f = frontierOf(open, LAYOUT)
  assert.equal(f.get('src/index/a.ts'), 'src/index')
  assert.equal(f.get('src/layout/c.ts'), 'src/layout')
  assert.equal(f.get('ui/app.ts'), 'ui')
  // Closed dir is its own endpoint; so is a fully-open-chain node.
  assert.equal(f.get('src/index'), 'src/index')
  assert.equal(f.get('src'), 'src')
})

test('frontierOf accepts directory paths (Go package imports)', () => {
  const open = new Set([''])
  const f = frontierOf(open, LAYOUT)
  assert.equal(f.get('src/index'), 'src') // dir rolls up like any node
})

test('frontierAtDepth pins aggregation to a fixed depth', () => {
  const f1 = frontierAtDepth(LAYOUT, 1)
  assert.equal(f1.get('src/index/a.ts'), 'src')
  assert.equal(f1.get('ui/app.ts'), 'ui')
  const f2 = frontierAtDepth(LAYOUT, 2)
  assert.equal(f2.get('src/index/a.ts'), 'src/index')
  assert.equal(f2.get('ui/app.ts'), 'ui/app.ts') // shallower than depth → itself
})

test('aggregateDeps rolls up, weights, and drops self/external/unresolved edges', () => {
  const frontier = frontierAtDepth(LAYOUT, 1)
  const edges = aggregateDeps(
    [
      edge('src/index/a.ts', 'ui/app.ts'),
      edge('src/index/b.ts', 'ui/app.ts'),
      edge('src/index/a.ts', 'src/layout/c.ts'), // both roll to 'src' → self-edge, dropped
      edge('src/index/a.ts', null), // unresolved, dropped
      edge('src/index/a.ts', 'react', true), // external, dropped
      edge('ui/app.ts', 'src/index/a.ts'),
    ],
    frontier,
    100
  )
  assert.deepEqual(edges, [
    { a: 'src', b: 'ui', weight: 2, id: 'src→ui' },
    { a: 'ui', b: 'src', weight: 1, id: 'ui→src' },
  ])
})

test('aggregateDeps drops endpoints missing from the frontier map (out of scope)', () => {
  const frontier = new Map([['src/index/a.ts', 'src']])
  const edges = aggregateDeps([edge('src/index/a.ts', 'ui/app.ts')], frontier, 100)
  assert.deepEqual(edges, [])
})

test('aggregateDeps caps at maxEdges with deterministic tie order', () => {
  const frontier = frontierAtDepth(LAYOUT, Number.MAX_SAFE_INTEGER)
  const input = [
    edge('src/index/a.ts', 'ui/app.ts'),
    edge('src/index/b.ts', 'ui/app.ts'),
    edge('src/layout/c.ts', 'ui/app.ts'),
  ]
  const edges = aggregateDeps(input, frontier, 2)
  assert.equal(edges.length, 2)
  // All weight 1 → ties break by id ascending.
  assert.deepEqual(
    edges.map((e) => e.id),
    ['src/index/a.ts→ui/app.ts', 'src/index/b.ts→ui/app.ts']
  )
  // Pure: same input twice → identical output.
  assert.deepEqual(aggregateDeps(input, frontier, 2), edges)
})
