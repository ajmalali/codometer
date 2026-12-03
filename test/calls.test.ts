import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractCallSites, resolveCalls, type CallResolveContext } from '../src/index/calls.js'
import type { CallSite, SymbolInfo } from '../src/index/types.js'

const brief = (s: CallSite) => (s.qualifier ? `${s.qualifier}.${s.name}` : s.name)

// ---- extraction fixtures (also the grammar node-name verification) -------

test('typescript call sites: bare, method, constructor, nested', async () => {
  const src = `
import { helper } from './util.js'
function outer() {
  helper()
  this.retry(inner())
  const s = new Session()
  obj.method(1)
}
`
  const sites = await extractCallSites('typescript', src)
  assert.deepEqual(sites.map(brief), ['helper', 'this.retry', 'inner', 'Session', 'obj.method'])
  assert.equal(sites[0]!.line, 4)
})

test('typescript: require noise dropped, dynamic import tolerated', async () => {
  const src = `
const fs = require('node:fs')
const mod = await import('./x.js')
run()
`
  const sites = await extractCallSites('typescript', src)
  assert.deepEqual(sites.map(brief), ['run'])
})

test('tsx call sites inside JSX', async () => {
  const src = `
export function App() {
  return <div onClick={() => handle(compute())}>{format(x)}</div>
}
`
  const sites = await extractCallSites('tsx', src)
  assert.deepEqual(sites.map(brief).sort(), ['compute', 'format', 'handle'])
})

test('javascript call sites', async () => {
  const src = `
greet()
console.log('x')
new Widget()
`
  const sites = await extractCallSites('javascript', src)
  assert.deepEqual(sites.map(brief), ['greet', 'console.log', 'Widget'])
})

test('python call sites: bare, self, module-qualified', async () => {
  const src = `
import os

class Runner:
    def go(self):
        self.step()
        os.getcwd()
        launch()
`
  const sites = await extractCallSites('python', src)
  assert.deepEqual(sites.map(brief), ['self.step', 'os.getcwd', 'launch'])
})

test('go call sites: bare, package-qualified, method on receiver', async () => {
  const src = `
package main

func run(s *Server) {
	setup()
	fmt.Println("x")
	s.handle()
}
`
  const sites = await extractCallSites('go', src)
  assert.deepEqual(sites.map(brief), ['setup', 'fmt.Println', 's.handle'])
})

test('rust call sites: bare, scoped, method; macros not captured', async () => {
  const src = `
fn main() {
    setup();
    let s = Server::new();
    s.handle();
    println!("hi");
}
`
  const sites = await extractCallSites('rust', src)
  assert.deepEqual(sites.map(brief), ['setup', 'Server.new', 's.handle'])
})

test('java call sites: bare, qualified, constructor', async () => {
  const src = `
class Main {
  void run() {
    setup();
    obj.handle();
    Widget w = new Widget();
  }
}
`
  const sites = await extractCallSites('java', src)
  assert.deepEqual(sites.map(brief), ['setup', 'obj.handle', 'Widget'])
})

// ---- resolution ----------------------------------------------------------

function sym(
  name: string,
  container: string | null,
  startLine: number,
  endLine: number,
  kind: SymbolInfo['kind'] = 'function'
): SymbolInfo {
  return { name, kind, container, signature: null, startLine, endLine }
}

const MAIN_SYMS: SymbolInfo[] = [
  sym('outer', null, 2, 10),
  sym('Session', null, 12, 20, 'class'),
  sym('start', 'Session', 13, 15, 'method'),
  sym('retry', 'Session', 16, 19, 'method'),
]
const UTIL_SYMS: SymbolInfo[] = [sym('helper', null, 1, 3), sym('hidden', 'C', 5, 6, 'method')]
const OTHER_SYMS: SymbolInfo[] = [sym('helper', null, 1, 2)]

const ctx: CallResolveContext = {
  symbolsOf: (p) =>
    p === 'src/main.ts' ? MAIN_SYMS : p === 'src/util.ts' ? UTIL_SYMS : p === 'src/other.ts' ? OTHER_SYMS : [],
  importsOf: (p) => (p === 'src/main.ts' ? ['src/other.ts', 'src/util.ts'] : []),
}

const site = (name: string, line: number, qualifier: string | null = null): CallSite => ({
  name,
  qualifier,
  line,
})

test('resolution: same-file bare call, with containing symbol', () => {
  const [e] = resolveCalls('src/main.ts', [site('outer', 14)], ctx)
  assert.equal(e!.fromSymbol, 'Session.start')
  assert.deepEqual([e!.toFile, e!.toSymbol, e!.resolved], ['src/main.ts', 'outer', true])
})

test('resolution: this/self prefers a sibling member of the container', () => {
  const [e] = resolveCalls('src/main.ts', [site('retry', 14, 'this')], ctx)
  assert.deepEqual([e!.fromSymbol, e!.toSymbol], ['Session.start', 'Session.retry'])
})

test('resolution: imported top-level, first path-sorted file wins ties', () => {
  const [e] = resolveCalls('src/main.ts', [site('helper', 3)], ctx)
  assert.deepEqual([e!.toFile, e!.toSymbol], ['src/other.ts', 'helper'])
})

test('resolution: imported member symbols are not reachable (top-level only)', () => {
  const [e] = resolveCalls('src/main.ts', [site('hidden', 3)], ctx)
  assert.equal(e!.resolved, false)
})

test('resolution: qualifier as type name resolves Struct::new / Foo.bar statics', () => {
  const [e] = resolveCalls('src/main.ts', [site('new', 3, 'Session')], ctx)
  assert.deepEqual([e!.toFile, e!.toSymbol, e!.resolved], ['src/main.ts', 'Session', true])
})

test('resolution: unresolved calls kept with name only', () => {
  const [e] = resolveCalls('src/main.ts', [site('unknown', 3, 'thing')], ctx)
  assert.deepEqual([e!.toFile, e!.toSymbol, e!.resolved, e!.name], [null, null, false, 'unknown'])
})

test('resolution: top level call site has null fromSymbol; deterministic', () => {
  const sites = [site('helper', 1)]
  const first = resolveCalls('src/main.ts', sites, ctx)
  assert.equal(first[0]!.fromSymbol, null)
  assert.deepEqual(resolveCalls('src/main.ts', sites, ctx), first)
})
