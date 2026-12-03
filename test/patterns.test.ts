import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computePatterns, type PatternKind } from '../src/analytics/patterns.js'
import { EventStore } from '../src/store.js'
import type { AgentEvent, AgentName, EventKind } from '../src/types.js'

const ROOT = '/repo'
const T0 = Date.parse('2026-08-20T10:00:00.000Z')

let seq = 0
function ev(
  kind: EventKind,
  sec: number,
  o: { sid?: string; agent?: AgentName; path?: string; payload?: Record<string, unknown> } = {}
): AgentEvent {
  return {
    id: String(++seq).padStart(8, '0'),
    ts: new Date(T0 + sec * 1000).toISOString(),
    repoId: 'test',
    sessionId: o.sid ?? 's1',
    agent: o.agent ?? 'claude-code',
    source: 'transcript',
    attribution: 'agent',
    kind,
    payload: { ...(o.path ? { path: `${ROOT}/${o.path}` } : {}), ...o.payload },
  }
}

/** Claude Code form: structuredPatch hunks. */
const hunk = (from: string, to: string) => ({ hunks: [{ oldStart: 1, newStart: 1, lines: [' ctx', `-${from}`, `+${to}`] }] })
/** Codex / opencode form: a unified diff string. */
const udiff = (from: string, to: string) => ({ unifiedDiff: `--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n ctx\n-${from}\n+${to}\n` })
const edit = (sec: number, from: string, to: string, path = 'a.ts') => ev('file.edit', sec, { path, payload: hunk(from, to) })
const cmd = (sec: number, command: string, ok: boolean, id = `c${sec}`) => [
  ev('command.run', sec, { payload: { command, toolUseId: id } }),
  ev('command.result', sec + 1, { payload: { toolUseId: id, ok } }),
]

function kinds(events: AgentEvent[]): PatternKind[] {
  return computePatterns(events, { repoRoot: ROOT })[0]!.patterns.map((p) => p.kind)
}

// ---- repeat-failed-edit ---------------------------------------------------

for (const [form, make] of [
  ['hunks', hunk],
  ['unifiedDiff', udiff],
] as const) {
  test(`repeat-failed-edit: same edit applied twice, last test failed (${form}) — and passing is not tagged`, () => {
    const applied = (sec: number) => ev('file.edit', sec, { path: 'a.ts', payload: make('a', 'b') })
    const failing = [applied(1), ...cmd(2, 'npm test', false), applied(4), ...cmd(5, 'npm test', false)]
    const passing = [applied(1), ...cmd(2, 'npm test', false), applied(4), ...cmd(5, 'npm test', true)]

    const [fail] = computePatterns(failing, { repoRoot: ROOT })
    assert.equal(fail!.outcome, 'fail')
    const hit = fail!.patterns.find((p) => p.kind === 'repeat-failed-edit')!
    assert.equal(hit.path, 'a.ts')
    assert.deepEqual(hit.eventIds.slice(0, 2), [failing[0]!.id, failing[3]!.id]) // the two applications

    const [pass] = computePatterns(passing, { repoRoot: ROOT })
    assert.equal(pass!.outcome, 'pass')
    assert.ok(!pass!.patterns.some((p) => p.kind === 'repeat-failed-edit'))
  })
}

test('repeat-failed-edit: different edits to one file are not a repeat', () => {
  assert.ok(!kinds([edit(1, 'a', 'b'), edit(2, 'b', 'c'), ...cmd(3, 'npm test', false)]).includes('repeat-failed-edit'))
})

// ---- flip-flop ------------------------------------------------------------

test('flip-flop: an edit whose text is later put back is tagged; progressive edits are not', () => {
  const flipped = [edit(1, 'a', 'b'), edit(2, 'x', 'y', 'other.ts'), edit(3, 'b', 'a')]
  const hit = computePatterns(flipped, { repoRoot: ROOT })[0]!.patterns.find((p) => p.kind === 'flip-flop')!
  assert.equal(hit.path, 'a.ts')
  assert.deepEqual(hit.eventIds, [flipped[0]!.id, flipped[2]!.id])

  assert.ok(!kinds([edit(1, 'a', 'b'), edit(2, 'b', 'c')]).includes('flip-flop'))
  assert.ok(!kinds([edit(1, 'a', 'b', 'p.ts'), edit(2, 'b', 'a', 'q.ts')]).includes('flip-flop')) // different files
})

test('flip-flop: a codex unified diff that is reverted is tagged', () => {
  const e = (sec: number, from: string, to: string) =>
    ev('file.edit', sec, { path: 'a.ts', agent: 'codex', payload: udiff(from, to) })
  assert.ok(kinds([e(1, 'a', 'b'), e(2, 'b', 'a')]).includes('flip-flop'))
})

// ---- reread ---------------------------------------------------------------

test('reread: 5 reads of one file with no edit between are tagged; 4, or an edit in the middle, are not', () => {
  const reads = (n: number, path = 'a.ts') => Array.from({ length: n }, (_, i) => ev('file.read', i, { path }))
  const five = reads(5)
  const hit = computePatterns(five, { repoRoot: ROOT })[0]!.patterns.find((p) => p.kind === 'reread')!
  assert.equal(hit.path, 'a.ts')
  assert.deepEqual(hit.eventIds, five.map((e) => e.id))

  assert.ok(!kinds(reads(4)).includes('reread'))
  const interrupted = [...reads(3), edit(3, 'a', 'b'), ...reads(3)]
  assert.ok(!kinds(interrupted).includes('reread'))
})

test('reread: threshold is an option', () => {
  const events = [0, 1, 2].map((i) => ev('file.read', i, { path: 'a.ts' }))
  const [s] = computePatterns(events, { repoRoot: ROOT, rereadCount: 3 })
  assert.deepEqual(s!.patterns.map((p) => p.kind), ['reread'])
})

// ---- abandoned ------------------------------------------------------------

test('abandoned: last command failed with no edit after it; an edit after, or a passing last command, is not', () => {
  const abandoned = [edit(1, 'a', 'b'), ...cmd(2, 'npm run build', false)]
  assert.ok(kinds(abandoned).includes('abandoned'))
  assert.ok(!kinds([...abandoned, edit(5, 'b', 'c')]).includes('abandoned'))
  assert.ok(!kinds([...abandoned, ...cmd(5, 'npm run build', true)]).includes('abandoned'))
})

// ---- outcome, agent and model ---------------------------------------------

test('outcome is the last test command; model is the one with the most output tokens', () => {
  const usage = (sec: number, model: string, outputTokens: number) => ev('api.usage', sec, { payload: { model, outputTokens } })
  const events = [
    ...cmd(1, 'npm test', false),
    ...cmd(3, 'npm test', true),
    ...cmd(5, 'ls', false), // not a test command
    usage(6, 'small', 10),
    usage(7, 'big', 500),
    usage(8, 'small', 20),
    ev('file.read', 9, { path: 'a.ts', sid: 's2', agent: 'codex' }),
  ]
  const [s1, s2] = computePatterns(events, { repoRoot: ROOT })
  assert.deepEqual([s1!.outcome, s1!.model, s1!.agent], ['pass', 'big', 'claude-code'])
  assert.deepEqual([s2!.outcome, s2!.model, s2!.agent], ['none', null, 'codex'])
})

// ---- the command ----------------------------------------------------------

function seedDb(dir: string, dbPath: string): void {
  const store = new EventStore(dbPath)
  let n = 0
  const put = (sid: string, agent: AgentName, kind: EventKind, payload: Record<string, unknown>) =>
    store.insert({
      ts: new Date(T0 + ++n * 1000).toISOString(),
      repoId: 'x',
      sessionId: sid,
      agent,
      source: 'transcript',
      attribution: 'agent',
      kind,
      payload,
      uniq: `${sid}:${n}`,
    })
  const test = (sid: string, agent: AgentName, ok: boolean) => {
    put(sid, agent, 'command.run', { command: 'npm test', toolUseId: `t${n}` })
    put(sid, agent, 'command.result', { toolUseId: `t${n - 1}`, ok })
  }
  const rereads = (sid: string, agent: AgentName) => {
    for (let i = 0; i < 5; i++) put(sid, agent, 'file.read', { path: `${dir}/a.ts` })
  }
  const model = (sid: string, agent: AgentName, m: string) => put(sid, agent, 'api.usage', { model: m, outputTokens: 5 })

  model('pass1', 'claude-code', 'm1')
  test('pass1', 'claude-code', true)
  model('fail1', 'claude-code', 'm1')
  rereads('fail1', 'claude-code')
  test('fail1', 'claude-code', false)
  model('fail2', 'codex', 'm2')
  test('fail2', 'codex', false)
  rereads('none1', 'opencode')
  store.close()
}

test('patterns command: rates by outcome, split by agent or model, as a table or JSON', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codometer-patterns-')))
  const dbPath = join(dir, 'events.db')
  try {
    seedDb(dir, dbPath)
    const cli = (...args: string[]) => {
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'patterns', dir, '--db', dbPath, ...args], {
        encoding: 'utf8',
      })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout
    }

    const all = JSON.parse(cli('--json'))
    assert.equal(all.groups.length, 1)
    const reread = all.groups[0].rows.find((r: any) => r.pattern === 'reread')
    assert.deepEqual(reread.pass, { sessions: 1, withPattern: 0, rate: 0 })
    assert.deepEqual(reread.fail, { sessions: 2, withPattern: 1, rate: 0.5 })
    assert.deepEqual(reread.none, { sessions: 1, withPattern: 1, rate: 1 }) // no test command: shown apart
    assert.equal(all.groups[0].rows.length, 5) // one row per pattern, thrash included

    const table = cli()
    assert.match(table, /reread\s+0\/1 \(0%\)\s+1\/2 \(50%\)\s+1\/1 \(100%\)/)
    assert.match(table, /1 passing, 2 failing, 1 with no outcome/)

    const byAgent = JSON.parse(cli('--by', 'agent', '--json'))
    assert.deepEqual(byAgent.groups.map((g: any) => g.group), ['claude-code', 'codex', 'opencode'])
    assert.deepEqual(byAgent.groups[0].sessions, { pass: 1, fail: 1, none: 0 })

    const byModel = JSON.parse(cli('--by', 'model', '--json'))
    assert.deepEqual(byModel.groups.map((g: any) => g.group), ['m1', 'm2', 'unknown'])
    assert.deepEqual(byModel.groups[2].sessions, { pass: 0, fail: 0, none: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
