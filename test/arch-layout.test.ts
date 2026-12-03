import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeArchLayout } from '../src/layout/arch-layout.js'
import { directoryArchMap } from '../src/arch/fallback.js'
import { resolveArch } from '../src/arch/resolve.js'
import { SHAPE_BY_CATEGORY, shapeForCategory } from '../src/layout/shapes.js'
import type { ImportEdge } from '../src/index/types.js'
import type { RawArchMap } from '../src/arch/types.js'

const FILES = [
  'src/api/routes.ts',
  'src/api/handlers.ts',
  'src/db/schema.sql',
  'src/db/client.ts',
  'src/ui/app.tsx',
  'src/ui/panel.tsx',
  'test/api.test.ts',
  'docs/design.md',
  'README.md',
  'package.json',
]

const IMPORTS: ImportEdge[] = [
  { from: 'src/ui/app.tsx', specifier: '../api/routes.js', to: 'src/api/routes.ts', external: false },
  { from: 'src/ui/panel.tsx', specifier: '../api/routes.js', to: 'src/api/routes.ts', external: false },
  { from: 'src/api/routes.ts', specifier: './handlers.js', to: 'src/api/handlers.ts', external: false },
  { from: 'src/api/handlers.ts', specifier: '../db/client.js', to: 'src/db/client.ts', external: false },
  { from: 'src/api/routes.ts', specifier: 'hono', to: null, external: true },
]

const RAW: RawArchMap = {
  summary: 'A small web service.',
  modules: [
    {
      id: 'api',
      name: 'API',
      description: 'HTTP endpoints.',
      paths: ['src/api'],
      keyFiles: [{ path: 'src/api/routes.ts', role: 'route table' }],
    },
    { id: 'db', name: 'Storage', description: 'Persistence.', paths: ['src/db'] },
    { id: 'ui', name: 'UI', description: 'Screens.', paths: ['src/ui'] },
  ],
}

const META = { generatedAt: '2026-08-24T00:00:00.000Z', source: 'claude-cli' }
const map = () => resolveArch(RAW, FILES, META)
const sizes = new Map(FILES.map((f, i) => [f, (i + 1) * 400]))

test('layout is deterministic and independent of input order', () => {
  const a = computeArchLayout(map(), IMPORTS, sizes)
  const b = computeArchLayout(map(), [...IMPORTS].reverse(), sizes)
  assert.deepEqual(a, b)
})

test('every file in the map lands on the diagram exactly once', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const placed = l.files.map((f) => f.path).sort()
  assert.deepEqual(placed, [...FILES].sort())
  assert.equal(new Set(placed).size, placed.length)
})

test('files sit inside their own module boundary', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const box = new Map(l.modules.map((m) => [m.id, m]))
  for (const f of l.files) {
    const m = box.get(f.moduleId)
    assert.ok(m, `${f.path} has no module`)
    assert.ok(f.x - f.w / 2 >= m.x - 0.001, `${f.path} escapes left`)
    assert.ok(f.x + f.w / 2 <= m.x + m.w + 0.001, `${f.path} escapes right`)
    assert.ok(f.z - f.d / 2 >= m.z - 0.001, `${f.path} escapes near`)
    assert.ok(f.z + f.d / 2 <= m.z + m.d + 0.001, `${f.path} escapes far`)
  }
})

test('module boundaries never overlap', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  for (let i = 0; i < l.modules.length; i++) {
    for (let j = i + 1; j < l.modules.length; j++) {
      const a = l.modules[i]!
      const b = l.modules[j]!
      const disjoint =
        a.x + a.w <= b.x + 0.001 ||
        b.x + b.w <= a.x + 0.001 ||
        a.z + a.d <= b.z + 0.001 ||
        b.z + b.d <= a.z + 0.001
      assert.ok(disjoint, `${a.id} overlaps ${b.id}`)
    }
  }
})

test('import direction sets the layers: importers sit above what they import', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const layerOf = new Map(l.modules.map((m) => [m.id, m.layer]))
  assert.ok(layerOf.get('ui')! < layerOf.get('api')!)
  assert.ok(layerOf.get('api')! < layerOf.get('db')!)
  // The unclaimed files (README, package.json, docs, test) form the catch-all,
  // which sinks to the floor rather than floating above real modules.
  const misc = l.modules.find((m) => m.synthesized)
  assert.ok(misc)
  assert.equal(misc.layer, Math.max(...layerOf.values()))
})

test('edges are module-level and carry the rolled-up import weight', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const ui = l.edges.find((e) => e.a === 'ui' && e.b === 'api')
  assert.ok(ui)
  assert.equal(ui.weight, 2) // app.tsx + panel.tsx both import routes.ts
  assert.equal(ui.back, false)
  assert.ok(!l.edges.some((e) => e.a === e.b))
})

test('shapes follow the file category, not the module', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const byPath = new Map(l.files.map((f) => [f.path, f]))
  assert.equal(byPath.get('src/db/schema.sql')!.shape, 'cylinder')
  // src/db/ is a data region, so even a .ts file in it is storage.
  assert.equal(byPath.get('src/db/client.ts')!.shape, 'cylinder')
  assert.equal(byPath.get('src/api/routes.ts')!.shape, 'box')
  assert.equal(byPath.get('test/api.test.ts')!.shape, 'diamond')
  assert.equal(byPath.get('docs/design.md')!.shape, 'sheet')
  assert.equal(byPath.get('package.json')!.shape, shapeForCategory('config'))
  assert.equal(SHAPE_BY_CATEGORY.source, 'box')
})

test('key files lead their module and get the wider footprint', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const routes = l.files.find((f) => f.path === 'src/api/routes.ts')!
  const handlers = l.files.find((f) => f.path === 'src/api/handlers.ts')!
  assert.equal(routes.rank, 0)
  assert.equal(routes.key, true)
  assert.equal(routes.role, 'route table')
  assert.ok(routes.w > handlers.w)
})

test('a module rearranges only when its own members change', () => {
  const before = computeArchLayout(map(), IMPORTS, sizes)
  const withExtra = resolveArch(RAW, [...FILES, 'src/ui/toast.tsx'], META)
  const after = computeArchLayout(withExtra, IMPORTS, sizes)
  const rel = (l: ReturnType<typeof computeArchLayout>, id: string) => {
    const m = l.modules.find((x) => x.id === id)!
    return l.files
      .filter((f) => f.moduleId === id)
      .map((f) => `${f.path}@${(f.x - m.x).toFixed(2)},${(f.z - m.z).toFixed(2)}`)
  }
  assert.deepEqual(rel(before, 'api'), rel(after, 'api'))
  assert.deepEqual(rel(before, 'db'), rel(after, 'db'))
})

test('the diagram is centred on the origin', () => {
  const l = computeArchLayout(map(), IMPORTS, sizes)
  const xs = l.modules.flatMap((m) => [m.x, m.x + m.w])
  const zs = l.modules.flatMap((m) => [m.z, m.z + m.d])
  assert.ok(Math.abs(Math.min(...xs) + Math.max(...xs)) < 1e-6)
  assert.ok(Math.abs((Math.min(...zs) + Math.max(...zs)) / 2) < l.depth)
  assert.ok(l.width > 0 && l.depth > 0)
})

test('cycles are broken, not laid out forever', () => {
  const cyclic: ImportEdge[] = [
    ...IMPORTS,
    { from: 'src/db/client.ts', specifier: '../ui/app.js', to: 'src/ui/app.tsx', external: false },
  ]
  const l = computeArchLayout(map(), cyclic, sizes)
  assert.ok(l.edges.some((e) => e.back), 'the cycle edge is flagged')
  assert.ok(l.modules.every((m) => Number.isFinite(m.layer)))
})

test('the directory fallback covers every file and caps module count', () => {
  const many = [
    ...FILES,
    ...Array.from({ length: 4 }, (_, i) =>
      Array.from({ length: 10 }, (_, j) => `packages/p${i}/f${j}.ts`)
    ).flat(),
    ...Array.from({ length: 5 }, (_, i) => `odd${i}/x.ts`),
  ]
  const fallback = directoryArchMap(many, 8)
  assert.equal(fallback.source, 'directories')
  assert.ok(fallback.modules.length <= 8)
  const covered = fallback.modules.flatMap((m) => m.files).sort()
  assert.deepEqual(covered, [...many].sort())
  // The oversized packages/ tree is split rather than swallowing the repo.
  assert.ok(fallback.modules.some((m) => m.name.startsWith('packages/')))
  assert.deepEqual(directoryArchMap(many, 8), directoryArchMap([...many].reverse(), 8))
})

test('the fallback lays out like any other map', () => {
  const l = computeArchLayout(directoryArchMap(FILES, 8), IMPORTS, sizes)
  assert.equal(l.source, 'directories')
  assert.deepEqual(l.files.map((f) => f.path).sort(), [...FILES].sort())
})
