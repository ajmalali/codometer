import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveArch, archFrontier, scopeArchMap } from '../src/arch/resolve.js'
import { buildDigest } from '../src/arch/digest.js'
import { extractJson, parseCliOutput } from '../src/arch/generate.js'
import type { RawArchMap } from '../src/arch/types.js'
import type { FileEntry, ImportEdge } from '../src/index/types.js'

const META = { generatedAt: '2026-08-23T00:00:00.000Z', source: 'claude-cli' }

const FILES = [
  'src/api/routes.ts',
  'src/api/handlers.ts',
  'src/db/schema.ts',
  'src/db/client.ts',
  'src/ui/app.tsx',
  'README.md',
  'stray.txt',
]

const RAW: RawArchMap = {
  summary: 'A small web service.',
  modules: [
    {
      id: 'api',
      name: 'API',
      description: 'HTTP endpoints.',
      paths: ['src/api'],
      keyFiles: [
        { path: 'src/api/routes.ts', role: 'route table' },
        { path: 'does/not/exist.ts', role: 'ghost' },
      ],
    },
    { id: 'db', name: 'DB', description: 'Storage.', paths: ['src/db'] },
    { id: 'ui', name: 'UI', description: 'Frontend.', paths: ['src/ui'] },
  ],
}

test('resolveArch partitions files by claims and buckets the rest into Misc', () => {
  const map = resolveArch(RAW, FILES, META)
  const byId = new Map(map.modules.map((m) => [m.id, m]))
  assert.deepEqual(byId.get('api')?.files, ['src/api/handlers.ts', 'src/api/routes.ts'])
  assert.deepEqual(byId.get('db')?.files, ['src/db/client.ts', 'src/db/schema.ts'])
  const misc = map.modules.find((m) => m.synthesized)
  assert.ok(misc)
  assert.deepEqual(misc.files, ['README.md', 'stray.txt'])
  // Invented keyFile paths are dropped; real ones survive.
  assert.deepEqual(byId.get('api')?.keyFiles, [{ path: 'src/api/routes.ts', role: 'route table' }])
})

test('resolveArch: deepest claim wins, file claims beat dir claims', () => {
  const raw: RawArchMap = {
    summary: '',
    modules: [
      { id: 'all', name: 'All', description: 'x', paths: ['src'] },
      { id: 'db', name: 'DB', description: 'x', paths: ['src/db'] },
      { id: 'one', name: 'One', description: 'x', paths: ['src/db/schema.ts'] },
    ],
  }
  const map = resolveArch(raw, FILES, META)
  const byId = new Map(map.modules.map((m) => [m.id, m.files]))
  assert.deepEqual(byId.get('one'), ['src/db/schema.ts'])
  assert.deepEqual(byId.get('db'), ['src/db/client.ts'])
  assert.ok(byId.get('all')!.includes('src/api/routes.ts'))
})

test('resolveArch drops invented paths and empty modules, dedupes ids', () => {
  const raw: RawArchMap = {
    summary: '',
    modules: [
      { id: 'api', name: 'A', description: 'x', paths: ['src/api'] },
      { id: 'api', name: 'B', description: 'x', paths: ['src/db'] },
      { id: 'ghost', name: 'G', description: 'x', paths: ['no/such/dir'] },
    ],
  }
  const map = resolveArch(raw, FILES, META)
  const ids = map.modules.filter((m) => !m.synthesized).map((m) => m.id)
  assert.deepEqual(ids, ['api', 'api-2'])
})

test('resolveArch is idempotent for a fixed input', () => {
  const a = resolveArch(RAW, FILES, META)
  const b = resolveArch(RAW, FILES, META)
  assert.deepEqual(a, b)
})

test('archFrontier covers files and attributes dirs to the majority module', () => {
  const map = resolveArch(RAW, FILES, META)
  const frontier = archFrontier(map)
  assert.equal(frontier.get('src/api/routes.ts'), 'api')
  assert.equal(frontier.get('src/api'), 'api')
  assert.equal(frontier.get('src/db'), 'db')
  // 'src' holds 2 api + 2 db + 1 ui files → api wins on count-then-order.
  assert.equal(frontier.get('src'), 'api')
})

const IMPORTS: ImportEdge[] = [
  { from: 'src/api/routes.ts', to: 'src/db/client.ts', specifier: './x', external: false },
  { from: 'src/api/handlers.ts', to: 'src/db/schema.ts', specifier: './x', external: false },
  { from: 'src/ui/app.tsx', to: 'src/api/routes.ts', specifier: './x', external: false },
]

test('buildDigest lists files with symbols and aggregated imports', () => {
  const files: FileEntry[] = FILES.map((path) => ({
    path,
    size: 1000,
    lang: path.endsWith('.ts') || path.endsWith('.tsx') ? 'typescript' : null,
  }))
  const digest = buildDigest({
    rootName: 'demo',
    files,
    outlineOf: (p) =>
      p === 'src/api/routes.ts'
        ? [{ name: 'route', kind: 'function', container: null, signature: null, startLine: 1, endLine: 2 }]
        : null,
    imports: IMPORTS,
    readme: '# Demo\nA demo service.',
    pkgDescription: 'demo pkg',
  })
  assert.match(digest, /# Repository: demo/)
  assert.match(digest, /src\/api\/routes\.ts \(typescript, 1000B\) — route/)
  assert.match(digest, /src\/api → src\/db — 2/)
  assert.match(digest, /A demo service/)
  assert.match(digest, /demo pkg/)
})

test('extractJson handles fences and prose framing', () => {
  const obj = { summary: 's', modules: [] }
  assert.deepEqual(extractJson(JSON.stringify(obj)), obj)
  assert.deepEqual(extractJson('```json\n' + JSON.stringify(obj) + '\n```'), obj)
  assert.deepEqual(extractJson('Here you go:\n' + JSON.stringify(obj) + '\nDone.'), obj)
  assert.throws(() => extractJson('no json here'))
})

test('parseCliOutput prefers structured_output and falls back to result text', () => {
  const raw = { summary: 's', modules: [{ id: 'a', name: 'A', description: 'd', paths: ['src'] }] }
  const structured = parseCliOutput(
    JSON.stringify({ structured_output: raw, result: 'ignored', model: 'claude-opus-5' })
  )
  assert.deepEqual(structured.raw, raw)
  assert.equal(structured.model, 'claude-opus-5')
  const fromText = parseCliOutput(JSON.stringify({ result: '```json\n' + JSON.stringify(raw) + '\n```' }))
  assert.deepEqual(fromText.raw, raw)
  assert.throws(() => parseCliOutput(JSON.stringify({ is_error: true, result: 'boom' })), /boom/)
})

test('scopeArchMap keeps the drawn file set and the map in agreement', () => {
  const map = resolveArch(RAW, FILES, META)
  const shown = ['src/api/routes.ts', 'src/db/schema.ts', '.hidden/notes.md']
  const scoped = scopeArchMap(map, shown)
  const covered = scoped.modules.flatMap((m) => m.files).sort()
  assert.deepEqual(covered, [...shown].sort())
  // The newly visible file has no claim, so it lands in the catch-all.
  const misc = scoped.modules.find((m) => m.synthesized)
  assert.ok(misc?.files.includes('.hidden/notes.md'))
  // Modules emptied by the narrower scope disappear rather than sitting blank.
  assert.ok(!scoped.modules.some((m) => m.files.length === 0))
  assert.deepEqual(scopeArchMap(map, shown), scopeArchMap(map, [...shown].reverse()))
})
