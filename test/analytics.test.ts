import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeAnalytics,
  classifyCommand,
  centralityFromImports,
  type AnalyticsOpts,
} from '../src/analytics/analytics.js'
import { estimateCost } from '../src/analytics/prices.js'
import { renderReport } from '../src/analytics/report.js'
import type { AgentEvent, EventKind, Attribution, EventSource } from '../src/types.js'

const ROOT = '/repo'
const T0 = Date.parse('2026-08-20T10:00:00.000Z')

let seq = 0
function ev(
  kind: EventKind,
  offsetSec: number,
  o: {
    sessionId?: string | null
    path?: string
    payload?: Record<string, unknown>
    attribution?: Attribution
    source?: EventSource
  } = {}
): AgentEvent {
  return {
    id: String(++seq).padStart(8, '0'),
    ts: new Date(T0 + offsetSec * 1000).toISOString(),
    repoId: 'test',
    sessionId: o.sessionId === undefined ? 's1' : o.sessionId,
    agent: 'claude-code',
    source: o.source ?? 'transcript',
    attribution: o.attribution ?? 'agent',
    kind,
    payload: { ...(o.path ? { path: `${ROOT}/${o.path}` } : {}), ...o.payload },
  }
}

function run(events: AgentEvent[], tSec: number, opts: Partial<AnalyticsOpts> = {}) {
  return computeAnalytics(events, T0 + tSec * 1000, { repoRoot: ROOT, ...opts })
}

// ---- edited-but-never-read ------------------------------------------------

test('edited-unread: edit without prior read alerts; read or create suppresses it', () => {
  const events = [
    ev('session.start', 0),
    ev('file.read', 1, { path: 'a.ts' }),
    ev('file.edit', 2, { path: 'a.ts' }), // read first — fine
    ev('file.edit', 3, { path: 'b.ts' }), // never read — alert
    ev('file.write', 4, { path: 'c.ts' }), // created by this session
    ev('file.edit', 5, { path: 'c.ts' }), // editing own creation — fine
  ]
  const a = run(events, 10)
  const unread = a.alerts.filter((x) => x.kind === 'edited-unread')
  assert.equal(unread.length, 1)
  assert.equal(unread[0]!.path, 'b.ts')
  assert.equal(unread[0]!.severity, 'warn')
  assert.equal(unread[0]!.sessionId, 's1')
})

test('edited-unread: repeat offending edits fold into one alert with a count', () => {
  const events = [
    ev('file.edit', 1, { path: 'b.ts' }),
    ev('file.edit', 2, { path: 'b.ts' }),
    ev('file.edit', 3, { path: 'b.ts' }),
  ]
  const a = run(events, 10)
  const unread = a.alerts.filter((x) => x.kind === 'edited-unread')
  assert.equal(unread.length, 1)
  assert.equal(unread[0]!.count, 3)
})

// ---- thrash ---------------------------------------------------------------

test('thrash: 4 edits of one file inside the window is critical', () => {
  const events = [0, 60, 120, 180].map((s) => ev('file.edit', s, { path: 'x.ts' }))
  events.unshift(ev('file.read', 0, { path: 'x.ts' })) // read first — not the unread alert
  const a = run(events, 300)
  const thrash = a.alerts.filter((x) => x.kind === 'thrash')
  assert.equal(thrash.length, 1)
  assert.equal(thrash[0]!.severity, 'critical')
  assert.equal(thrash[0]!.count, 4)
  assert.equal(thrash[0]!.ts, T0 + 180_000) // fired at the 4th edit
})

test('thrash: the same 4 edits spread over hours never fire', () => {
  const events = [0, 3600, 7200, 10800].map((s) => ev('file.edit', s, { path: 'x.ts' }))
  events.unshift(ev('file.read', 0, { path: 'x.ts' }))
  const a = run(events, 11000)
  assert.equal(a.alerts.filter((x) => x.kind === 'thrash').length, 0)
})

test('thrash: replay — before the 4th edit the alert does not exist yet', () => {
  const events = [ev('file.read', 0, { path: 'x.ts' }), ...[0, 60, 120, 180].map((s) => ev('file.edit', s, { path: 'x.ts' }))]
  assert.equal(run(events, 179).alerts.filter((x) => x.kind === 'thrash').length, 0)
  assert.equal(run(events, 181).alerts.filter((x) => x.kind === 'thrash').length, 1)
})

// ---- unattributed ---------------------------------------------------------

test('unattributed: FS change during a live session alerts; bursts merge', () => {
  const events = [
    ev('session.start', 0),
    ev('file.read', 1, { path: 'a.ts' }),
    ev('file.edit', 10, { path: 'z.ts', sessionId: null, attribution: 'unknown', source: 'fs' }),
    ev('file.edit', 20, { path: 'y.ts', sessionId: null, attribution: 'unknown', source: 'fs' }),
    ev('file.edit', 30, { path: 'w.ts', sessionId: null, attribution: 'unknown', source: 'fs' }),
  ]
  const a = run(events, 60)
  const ua = a.alerts.filter((x) => x.kind === 'unattributed')
  assert.equal(ua.length, 1)
  assert.equal(ua[0]!.count, 3)
  assert.match(ua[0]!.message, /z\.ts/)
})

test('unattributed: FS changes with no live session are not alerts', () => {
  const events = [ev('file.edit', 10, { path: 'z.ts', sessionId: null, attribution: 'unknown', source: 'fs' })]
  const a = run(events, 60)
  assert.equal(a.alerts.filter((x) => x.kind === 'unattributed').length, 0)
})

test('unattributed: FS changes long after the session went idle do not alert', () => {
  const events = [
    ev('session.start', 0),
    ev('file.read', 1, { path: 'a.ts' }),
    ev('file.edit', 3600, { path: 'z.ts', sessionId: null, attribution: 'unknown', source: 'fs' }),
  ]
  const a = run(events, 4000)
  assert.equal(a.alerts.filter((x) => x.kind === 'unattributed').length, 0)
})

// ---- blast radius ---------------------------------------------------------

test('blast radius: import-weighted sum of changed files, alert past threshold', () => {
  const centrality = new Map([
    ['hub.ts', 0.5],
    ['a.ts', 0.3],
    ['b.ts', 0.2],
  ])
  const events = [ev('file.read', 0, { path: 'hub.ts' }), ev('file.edit', 1, { path: 'hub.ts' })]
  const a = run(events, 10, { centrality })
  assert.equal(a.sessions[0]!.blastRadius, 0.5)
  const br = a.alerts.filter((x) => x.kind === 'blast-radius')
  assert.equal(br.length, 1)
  assert.equal(br[0]!.severity, 'critical') // 0.5 ≥ 2 × 0.1
})

test('blast radius: falls back to changed/fileCount without centrality', () => {
  const events = [ev('file.read', 0, { path: 'a.ts' }), ev('file.edit', 1, { path: 'a.ts' })]
  const a = run(events, 10, { fileCount: 100 })
  assert.equal(a.sessions[0]!.blastRadius, 0.01)
  assert.equal(a.alerts.filter((x) => x.kind === 'blast-radius').length, 0)
})

test('centralityFromImports: in-degree weighting, normalized to 1', () => {
  const files = ['a.ts', 'b.ts', 'c.ts']
  const edges = [
    { from: 'b.ts', specifier: './a', to: 'a.ts', external: false },
    { from: 'c.ts', specifier: './a', to: 'a.ts', external: false },
    { from: 'c.ts', specifier: 'react', to: null, external: true },
  ]
  const w = centralityFromImports(edges, files)
  assert.equal(w.get('a.ts'), 3 / 5)
  assert.equal(w.get('b.ts'), 1 / 5)
  const total = [...w.values()].reduce((s, x) => s + x, 0)
  assert.ok(Math.abs(total - 1) < 1e-9)
})

// ---- commands -------------------------------------------------------------

test('classifyCommand: deterministic pattern classes', () => {
  assert.equal(classifyCommand('npm test'), 'test')
  assert.equal(classifyCommand('node --test --import tsx test/*.test.ts'), 'test')
  assert.equal(classifyCommand('cargo test --workspace'), 'test')
  assert.equal(classifyCommand('tsc --noEmit'), 'typecheck')
  assert.equal(classifyCommand('npm run build'), 'build')
  assert.equal(classifyCommand('eslint src/'), 'lint')
  assert.equal(classifyCommand('npm install ws'), 'install')
  assert.equal(classifyCommand('git status'), 'git')
  assert.equal(classifyCommand('ls -la'), 'other')
})

test('command outcomes: paired by toolUseId, pass/fail from the tool_result is_error', () => {
  const events = [
    ev('command.run', 0, { payload: { command: 'npm test', toolUseId: 't1' } }),
    ev('command.run', 1, { payload: { command: 'npm run build', toolUseId: 't2' } }),
    ev('command.result', 5, { payload: { toolUseId: 't1', ok: false } }),
    ev('command.result', 6, { payload: { toolUseId: 't2', ok: true } }),
  ]
  const a = run(events, 10)
  assert.deepEqual(
    a.commands.map((c) => [c.classification, c.outcome]),
    [
      ['test', 'fail'],
      ['build', 'pass'],
    ]
  )
  assert.equal(a.sessions[0]!.testRuns, 1)
  assert.equal(a.sessions[0]!.testFails, 1)
})

test('command outcomes: results without ok stay unknown; unmatched runs surface as unknown', () => {
  const events = [
    ev('command.run', 0, { payload: { command: 'pytest' } }),
    ev('command.result', 5, { payload: {} }), // old event shape — FIFO pairing, no ok
    ev('command.run', 6, { payload: { command: 'go test ./...' } }), // never resolves
  ]
  const a = run(events, 10)
  assert.deepEqual(
    a.commands.map((c) => c.outcome),
    ['unknown', 'unknown']
  )
  assert.equal(a.sessions[0]!.testRuns, 2)
})

// ---- cost -----------------------------------------------------------------

test('cost: priced from the bundled table; unknown models counted, not guessed', () => {
  assert.equal(
    estimateCost('claude-sonnet-4-5-20250929', { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    18
  )
  assert.ok(Math.abs(estimateCost('claude-sonnet-4-5-20250929', { cacheReadTokens: 1_000_000 })! - 0.3) < 1e-9)
  assert.equal(estimateCost('made-up-model', { inputTokens: 5 }), null)

  const events = [
    ev('api.usage', 0, {
      payload: { model: 'claude-opus-5', inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
    ev('api.usage', 1, { payload: { model: 'mystery-model', inputTokens: 1000 } }),
  ]
  const a = run(events, 10)
  assert.equal(a.sessions[0]!.costUsd, 30)
  assert.equal(a.sessions[0]!.unpricedRequests, 1)
  assert.equal(a.totalCostUsd, 30)
  assert.equal(a.sessions[0]!.tokens.input, 1_001_000)
})

// ---- purity / replay ------------------------------------------------------

test('scrub equals live: analytics at t equals analytics over the prefix', () => {
  const events = [
    ev('session.start', 0),
    ev('file.edit', 1, { path: 'b.ts' }),
    ev('file.edit', 2, { path: 'b.ts' }),
    ev('command.run', 3, { payload: { command: 'npm test', toolUseId: 't1' } }),
    ev('command.result', 4, { payload: { toolUseId: 't1', ok: true } }),
    ev('file.edit', 100, { path: 'b.ts' }),
    ev('file.edit', 101, { path: 'b.ts' }),
  ]
  const frozen = JSON.stringify(events)
  const atT = run(events, 50)
  const prefixOnly = run(events.slice(0, 5), 50)
  assert.deepEqual(JSON.parse(JSON.stringify(atT)), JSON.parse(JSON.stringify(prefixOnly)))
  assert.equal(JSON.stringify(events), frozen) // inputs never mutated
})

// ---- report ---------------------------------------------------------------

test('report: markdown carries blast radius, alerts, cost, and outcomes', () => {
  const events = [
    ev('session.start', 0),
    ev('file.edit', 1, {
      path: 'b.ts',
      payload: { astSummary: 'function `foo` added', hunks: [{ oldStart: 1, newStart: 1, lines: ['+foo'] }] },
    }),
    ev('command.run', 2, { payload: { command: 'npm test', toolUseId: 't1' } }),
    ev('command.result', 3, { payload: { toolUseId: 't1', ok: true } }),
    ev('api.usage', 4, { payload: { model: 'claude-opus-5', inputTokens: 200_000, outputTokens: 10_000 } }),
  ]
  const analytics = run(events, 10, { fileCount: 10 })
  const md = renderReport({
    session: analytics.sessions[0]!,
    analytics,
    events,
    repoRoot: ROOT,
    generatedAt: new Date(T0 + 20_000).toISOString(),
  })
  assert.match(md, /# Codometer session report/)
  assert.match(md, /Blast radius: 10%/)
  assert.match(md, /edited-unread/) // b.ts was never read
  assert.match(md, /✅ `npm test`/)
  assert.match(md, /\$1\.25/) // 0.2M × $5 + 0.01M × $25
  assert.match(md, /function `foo` added/)
  assert.match(md, /```diff/)
})

// ---- patterns -------------------------------------------------------------

test('patterns: alerts name the patterns beside thrash, and the report lists them with their events', () => {
  const hunk = (from: string, to: string) => ({ hunks: [{ oldStart: 1, newStart: 1, lines: [`-${from}`, `+${to}`] }] })
  const events = [
    ev('file.read', 0, { path: 'x.ts' }),
    ev('file.edit', 1, { path: 'x.ts', payload: hunk('a', 'b') }),
    ev('file.edit', 2, { path: 'x.ts', payload: hunk('b', 'a') }), // flip-flop
    ev('file.edit', 3, { path: 'x.ts', payload: hunk('a', 'b') }),
    ev('file.edit', 4, { path: 'x.ts', payload: hunk('b', 'a') }), // 4th edit: thrash
    ev('command.run', 5, { payload: { command: 'npm test', toolUseId: 't1' } }),
    ev('command.result', 6, { payload: { toolUseId: 't1', ok: false } }), // abandoned
  ]
  const a = run(events, 10)

  assert.deepEqual(
    [...new Set(a.alerts.map((x) => x.kind))].sort(),
    ['abandoned', 'flip-flop', 'repeat-failed-edit', 'thrash']
  )
  const flip = a.alerts.find((x) => x.kind === 'flip-flop')!
  assert.deepEqual([flip.sessionId, flip.path, flip.severity], ['s1', 'x.ts', 'warn'])
  assert.equal(a.alerts.find((x) => x.kind === 'thrash')!.severity, 'critical') // thrash is unchanged

  const sp = a.patterns[0]!
  assert.equal(sp.outcome, 'fail')
  assert.ok(sp.patterns.some((p) => p.kind === 'thrash')) // thrash counts as one more pattern

  const md = renderReport({ session: a.sessions[0]!, analytics: a, events, repoRoot: ROOT, generatedAt: new Date(T0).toISOString() })
  assert.match(md, /## Patterns \(\d+\)/)
  assert.match(md, new RegExp(`\\*\\*flip-flop\\*\\* — .*\`${events[1]!.id}\`, \`${events[2]!.id}\``))
  assert.match(md, /\*\*abandoned\*\*/)
})
