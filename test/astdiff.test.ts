import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diffOutlines, summarizeDiff } from '../src/index/astdiff.js'
import type { SymbolInfo } from '../src/index/types.js'

const sym = (over: Partial<SymbolInfo> & { name: string }): SymbolInfo => ({
  kind: 'function',
  container: null,
  signature: '()',
  startLine: 1,
  endLine: 1,
  ...over,
})

test('added, removed, signature change', () => {
  const before = [sym({ name: 'retry', signature: '(fn)' }), sym({ name: 'old' })]
  const after = [sym({ name: 'retry', signature: '(fn, attempts)' }), sym({ name: 'handleAuth' })]
  const d = diffOutlines(before, after)
  assert.deepEqual(d.added.map((s) => s.name), ['handleAuth'])
  assert.deepEqual(d.removed.map((s) => s.name), ['old'])
  assert.deepEqual(d.signatureChanged.map((c) => c.after.name), ['retry'])
  assert.equal(
    summarizeDiff(d),
    'function `handleAuth` added; function `old` removed; signature of `retry` changed'
  )
})

test('line moves alone are not changes', () => {
  const before = [sym({ name: 'a', startLine: 1, endLine: 3 })]
  const after = [sym({ name: 'a', startLine: 40, endLine: 42 })]
  assert.equal(summarizeDiff(diffOutlines(before, after)), null)
})

test('methods are labeled with their container', () => {
  const d = diffOutlines([], [sym({ name: 'start', kind: 'method', container: 'Session' })])
  assert.equal(summarizeDiff(d), 'method `Session.start` added')
})

test('same name in different containers are distinct symbols', () => {
  const before = [sym({ name: 'get', kind: 'method', container: 'A' })]
  const after = [
    sym({ name: 'get', kind: 'method', container: 'A' }),
    sym({ name: 'get', kind: 'method', container: 'B' }),
  ]
  const d = diffOutlines(before, after)
  assert.deepEqual(d.added.map((s) => `${s.container}.${s.name}`), ['B.get'])
  assert.equal(d.removed.length, 0)
})

test('long diffs are capped with a "more changes" tail', () => {
  const after = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => sym({ name }))
  const s = summarizeDiff(diffOutlines([], after))!
  assert.match(s, /and 2 more changes$/)
})
