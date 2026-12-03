import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RepoIndexer } from '../src/index/indexer.js'

function makeFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'codometer-idx-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'node_modules', 'junk'), { recursive: true })
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n')
  writeFileSync(join(root, 'ignored.txt'), 'nope')
  writeFileSync(join(root, 'node_modules', 'junk', 'big.js'), 'x'.repeat(1000))
  writeFileSync(join(root, 'README.md'), '# fixture')
  writeFileSync(
    join(root, 'src', 'util.ts'),
    `export function greet(name: string): string { return 'hi ' + name }\n`
  )
  writeFileSync(
    join(root, 'src', 'main.ts'),
    `import { greet } from './util.js'\nexport function main() { console.log(greet('x')) }\n`
  )
  return root
}

test('indexer: build, outlines, imports, layout, incremental update', async (t) => {
  const root = makeFixtureRepo()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const indexer = new RepoIndexer(root)
  await indexer.build()

  const snap = indexer.snapshot()
  assert.equal(snap.status, 'ready')
  // default scope hides dotfiles and git-ignored files; 'all' lists them flagged
  const paths = indexer.fileList().map((f) => f.path)
  assert.deepEqual(paths, ['README.md', 'src/main.ts', 'src/util.ts'])
  const all = indexer.fileList('all')
  assert.deepEqual(
    all.map((f) => f.path),
    ['.gitignore', 'README.md', 'ignored.txt', 'src/main.ts', 'src/util.ts']
  )
  assert.equal(all.find((f) => f.path === '.gitignore')!.hidden, true)
  assert.equal(all.find((f) => f.path === 'ignored.txt')!.ignored, true)
  assert.ok(indexer.layout('all').some((n) => n.path === 'ignored.txt'))
  assert.ok(!indexer.layout().some((n) => n.path === 'ignored.txt'))

  // outlines
  const outline = indexer.outline('src/util.ts')!
  assert.deepEqual(outline.symbols.map((s) => s.name), ['greet'])
  assert.equal(indexer.outline(join(root, 'src', 'util.ts'))!.path, 'src/util.ts') // abs paths work too

  // import graph: main → util resolved
  const edges = indexer.imports()
  const resolved = edges.find((e) => e.from === 'src/main.ts')!
  assert.equal(resolved.to, 'src/util.ts')
  assert.equal(resolved.external, false)

  // call graph: main's greet() resolves to util; console.log stays unresolved
  assert.ok(snap.callSites >= 2)
  const calls = indexer.calls('src/main.ts')!
  const greetCall = calls.find((e) => e.name === 'greet')!
  assert.deepEqual(
    [greetCall.fromSymbol, greetCall.toFile, greetCall.toSymbol, greetCall.resolved],
    ['main', 'src/util.ts', 'greet', true]
  )
  assert.equal(calls.find((e) => e.name === 'log')!.resolved, false)
  assert.deepEqual(
    indexer.callsInto('src/util.ts').map((e) => `${e.fromFile}:${e.name}`),
    ['src/main.ts:greet']
  )

  // layout covers all files and is cached deterministically
  const layout = indexer.layout()
  assert.ok(layout.some((n) => n.path === 'src/main.ts'))
  assert.deepEqual(indexer.layout(), layout)

  // incremental update with an outline-level change → astSummary
  writeFileSync(
    join(root, 'src', 'util.ts'),
    `export function greet(name: string, loud: boolean): string { return 'hi' }\nexport function shout() {}\n`
  )
  const summary = await indexer.update(join(root, 'src', 'util.ts'))
  assert.equal(summary, 'function `shout` added; signature of `greet` changed')

  // body-only change → no summary
  writeFileSync(
    join(root, 'src', 'util.ts'),
    `export function greet(name: string, loud: boolean): string { return 'HI ' + name }\nexport function shout() {}\n`
  )
  assert.equal(await indexer.update('src/util.ts'), null)

  // call cache invalidates on updates: main can now reach the new shout()
  writeFileSync(
    join(root, 'src', 'main.ts'),
    `import { greet, shout } from './util.js'\nexport function main() { shout(); return greet('x') }\n`
  )
  await indexer.update('src/main.ts')
  const shoutCall = indexer.calls('src/main.ts')!.find((e) => e.name === 'shout')!
  assert.deepEqual([shoutCall.toFile, shoutCall.toSymbol], ['src/util.ts', 'shout'])
  assert.deepEqual(
    indexer
      .callsInto('src/util.ts')
      .map((e) => e.name)
      .sort(),
    ['greet', 'shout']
  )

  // new file appears in tree, layout regenerates
  writeFileSync(join(root, 'src', 'extra.ts'), 'export const x = 1\n')
  await indexer.update('src/extra.ts')
  assert.ok(indexer.fileList().some((f) => f.path === 'src/extra.ts'))
  assert.ok(indexer.layout().some((n) => n.path === 'src/extra.ts'))

  // deletion
  rmSync(join(root, 'src', 'extra.ts'))
  await indexer.update('src/extra.ts')
  assert.ok(!indexer.fileList().some((f) => f.path === 'src/extra.ts'))

  // paths outside the repo are ignored
  assert.equal(await indexer.update('/etc/hosts'), null)
})
