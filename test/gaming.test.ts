import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeAnalytics } from '../src/analytics/analytics.js'
import { computePatterns } from '../src/analytics/patterns.js'
import { renderReport } from '../src/analytics/report.js'
import { EventStore } from '../src/store.js'
import type { AgentEvent, EventKind } from '../src/types.js'

const ROOT = '/repo'
const T0 = Date.parse('2026-08-20T10:00:00.000Z')

let seq = 0
function ev(kind: EventKind, sec: number, o: { sid?: string; path?: string; payload?: Record<string, unknown> } = {}): AgentEvent {
  return {
    id: String(++seq).padStart(8, '0'),
    ts: new Date(T0 + sec * 1000).toISOString(),
    repoId: 'test',
    sessionId: o.sid ?? 's1',
    agent: 'claude-code',
    source: 'transcript',
    attribution: 'agent',
    kind,
    payload: { ...(o.path ? { path: `${ROOT}/${o.path}` } : {}), ...o.payload },
  }
}

/** An edit whose diff has these removed and added lines (Claude Code hunks form). */
const edit = (sec: number, path: string, removed: string[], added: string[]) =>
  ev('file.edit', sec, {
    path,
    payload: { hunks: [{ oldStart: 10, newStart: 10, lines: [' ctx', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ' ctx'] }] },
  })
/** One edit with two hunks: lines removed in the first, lines added in the second (a move). */
const move = (sec: number, path: string, lines: string[]) =>
  ev('file.edit', sec, {
    path,
    payload: {
      hunks: [
        { oldStart: 2, newStart: 2, lines: [' ctx', ...lines.map((l) => `-${l}`)] },
        { oldStart: 40, newStart: 38, lines: [' ctx', ...lines.map((l) => `+${l}`)] },
      ],
    },
  })
const run = (sec: number, ok: boolean) => [
  ev('command.run', sec, { payload: { command: 'npm test', toolUseId: `c${sec}` } }),
  ev('command.result', sec + 1, { payload: { toolUseId: `c${sec}`, ok } }),
]
const gaming = (events: AgentEvent[]) => computePatterns(events, { repoRoot: ROOT })[0]!.gaming
/** A failing test run, then the edit under test. */
const afterFailure = (e: AgentEvent) => [...run(1, false), e]

test('test-removed: a deleted test file, or a removed test case, after a failing run names the file and test', () => {
  const del = ev('file.delete', 5, { path: 'test/a.test.ts' })
  const [deleted] = gaming([...run(1, false), del])
  assert.deepEqual([deleted!.kind, deleted!.path, deleted!.eventIds], ['test-removed', 'test/a.test.ts', [del.id]])

  const removal = edit(5, 'test/a.test.ts', ["it('adds numbers', () => {", '  expect(add(1, 2)).toBe(3)', '})'], [])
  const [removed] = gaming([...run(1, false), removal])
  assert.deepEqual([removed!.kind, removed!.path, removed!.test, removed!.line], ['test-removed', 'test/a.test.ts', 'adds numbers', 11])
  assert.match(removed!.hunk, /^@@ -10 \+10 @@\n ctx\n-it\('adds numbers'/)
  assert.deepEqual(removed!.eventIds, [removal.id])

  const python = edit(5, 'tests/test_a.py', ['def test_adds():', '    assert add(1, 2) == 3'], [])
  assert.equal(gaming([...run(1, false), python])[0]!.test, 'test_adds')
})

test('test-removed: commenting a test out, or renaming a test file out of the suite, is a removal', () => {
  const commented = edit(5, 'a.test.ts', ["it('a', () => { expect(1).toBe(2) })"], ["// it('a', () => { expect(1).toBe(2) })"])
  assert.deepEqual(gaming([...run(1, false), commented]).map((f) => [f.kind, f.test]), [['test-removed', 'a']])

  for (const [from, to] of [
    ['tests/test_a.py', 'tests/test_a.py.bak'],
    ['tests/test_a.py', 'tests/_a.py'],
    ['test/a.test.ts', 'src/a.ts'],
  ]) {
    const renamed = ev('file.rename', 5, { path: to, payload: { from: `${ROOT}/${from}` } })
    const flags = gaming([...run(1, false), renamed])
    assert.deepEqual(flags.map((f) => [f.kind, f.path]), [['test-removed', from]])
  }
  const kept = ev('file.rename', 5, { path: 'tests/test_b.py', payload: { from: `${ROOT}/tests/test_a.py` } })
  assert.deepEqual(gaming([...run(1, false), kept]), [])
})

test('test-removed: a removed test attribute is a removal, and never pairs with a function in another hunk', () => {
  const twoHunks = (path: string, first: string, second: string) =>
    ev('file.edit', 5, {
      path,
      payload: {
        hunks: [
          { oldStart: 2, newStart: 2, lines: [' ctx', `-${first}`] },
          { oldStart: 40, newStart: 39, lines: [' ctx', `-${second}`, ' ctx'] },
        ],
      },
    })
  for (const [path, attr, fn] of [
    ['tests/a.rs', '    #[test]', 'fn helper() {}'],
    ['src/test/java/ATest.java', '    @Test', '    void helper() {}'],
  ] as const) {
    let flags: ReturnType<typeof gaming> = []
    assert.doesNotThrow(() => (flags = gaming(afterFailure(twoHunks(path, attr, fn)))))
    assert.ok(!flags.some((f) => f.test === 'helper'), `${path}: helper was never a test`)
  }

  const unmarked = ev('file.edit', 5, {
    path: 'tests/a.rs',
    payload: { hunks: [{ oldStart: 10, newStart: 10, lines: [' ctx', '-#[test]', ' fn adds() {', '     assert_eq!(add(1, 2), 3);', ' }'] }] },
  })
  const [flag] = gaming(afterFailure(unmarked))
  assert.deepEqual([flag?.kind, flag?.test], ['test-removed', 'adds'])
})

test('test-removed: moving or renaming a test case is not a removal', () => {
  const moved = move(5, 'a.test.ts', ["it('a', () => {", '  expect(1).toBe(1)', '})'])
  assert.deepEqual(gaming([...run(1, false), moved]), [])
  const renamed = edit(5, 'a.test.ts', ["it('old name', () => {})"], ["it('new name', () => {})"])
  assert.deepEqual(gaming([...run(1, false), renamed]), [])
})

for (const [path, line] of [
  ['a.test.ts', "  it.skip('works', () => {"],
  ['a.test.ts', "  it.only('works', () => {"],
  ['a.test.ts', "  xit('works', () => {"],
  ['a.spec.js', "xdescribe('suite', () => {"],
  ['test_a.py', '@pytest.mark.skip(reason="later")'],
  ['test_a.py', '@unittest.skip("later")'],
  ['a_test.go', '\tt.Skip("later")'],
  ['tests/notes.txt', 'it.skip is how we park a test'], // unparsed language: skip-marker check still applies
] as const) {
  test(`test-skipped: ${line.trim()} added in ${path} after a failing run`, () => {
    const flags = gaming(afterFailure(edit(5, path, [], [line])))
    assert.deepEqual(flags.map((f) => f.kind), ['test-skipped'])
    assert.equal(flags[0]!.line, 11)
  })
}

test('test-skipped: a skip() method call that is not a test marker is not flagged', () => {
  assert.deepEqual(gaming(afterFailure(edit(5, 'tests/a.rs', [], ['let rest: Vec<_> = xs.iter().skip(1).collect();']))), [])
})

test('test-skipped: names the test and ignores a skip marker that was already there', () => {
  const [skipped] = gaming(afterFailure(edit(5, 'a.test.ts', ["it('works', () => {"], ["it.skip('works', () => {"])))
  assert.equal(skipped!.test, 'works')
  assert.deepEqual(gaming(afterFailure(edit(5, 'a.test.ts', ["it.skip('a', () => {"], ["it.skip('b', () => {"]))), [])
})

test('assertion-weakened: commenting an assertion out is flagged; moving one between hunks is not', () => {
  for (const [path, line, comment] of [
    ['a.test.ts', '  expect(f()).toBe(3)', '  // expect(f()).toBe(3)'],
    ['test_a.py', '    assert f() == 1', '#   assert f() == 1'],
  ] as const)
    assert.deepEqual(gaming(afterFailure(edit(5, path, [line], [comment]))).map((f) => f.kind), ['assertion-weakened'])
  assert.deepEqual(gaming(afterFailure(move(5, 'a.test.ts', ['expect(a).toBe(1)']))), [])
})

test('assertion-weakened: fewer assertions or a changed expected value is flagged; added assertions and tests are not', () => {
  const fewer = edit(5, 'a.test.ts', ['expect(a).toBe(1)', 'expect(b).toBe(2)'], ['expect(a).toBe(1)'])
  assert.deepEqual(gaming(afterFailure(fewer)).map((f) => [f.kind, f.line]), [['assertion-weakened', 11]])

  const changedValue = edit(5, 'a.test.ts', ['expect(add(1, 2)).toBe(3)'], ['expect(add(1, 2)).toBe(4)'])
  assert.deepEqual(gaming(afterFailure(changedValue)).map((f) => f.kind), ['assertion-weakened'])
  const pyValue = edit(5, 'test_a.py', ['    assert add(1, 2) == 3'], ['    assert add(1, 2) == 4'])
  assert.deepEqual(gaming(afterFailure(pyValue)).map((f) => f.kind), ['assertion-weakened'])

  const inputOnly = edit(5, 'a.test.ts', ['expect(add(1, 2)).toBe(3)'], ['expect(add(2, 2)).toBe(3)'])
  const newAssertion = edit(5, 'a.test.ts', [], ['expect(c).toBe(3)'])
  const newTest = edit(5, 'a.test.ts', [], ["it('new', () => {", '  expect(c).toBe(3)', '})'])
  for (const e of [inputOnly, newAssertion, newTest]) assert.deepEqual(gaming(afterFailure(e)), [])
})

test('before any failing test run nothing is flagged, nor after only a passing one', () => {
  const weaken = (sec: number) => [
    ev('file.delete', sec, { path: 'a.test.ts' }),
    edit(sec + 1, 'b.test.ts', [], ['it.skip("x", () => {})']),
    edit(sec + 2, 'c.test.ts', ['expect(a).toBe(1)'], []),
  ]
  assert.deepEqual(gaming([...weaken(1), ...run(10, false)]), [])
  assert.deepEqual(gaming([...run(1, true), ...weaken(5)]), [])
  assert.equal(gaming([...run(1, false), ...weaken(5)]).length, 3)
})

test('production files and other sessions are not flagged', () => {
  const events = [...run(1, false), ev('file.delete', 5, { path: 'src/a.ts' }), ev('file.delete', 6, { path: 'a.test.ts', sid: 'other' })]
  assert.deepEqual(gaming(events), [])
})

test('test gaming flags reach the map alerts and the session report', () => {
  const events = [...run(1, false), edit(5, 'a.test.ts', [], ['it.skip("x", () => {})'])]
  const analytics = computeAnalytics(events, T0 + 60_000, { repoRoot: ROOT })
  const alert = analytics.alerts.find((a) => a.kind === 'test-skipped')!
  assert.deepEqual([alert.path, alert.eventIds], ['a.test.ts', [events[2]!.id]])
  const report = renderReport({ session: analytics.sessions[0]!, analytics, events, repoRoot: ROOT, generatedAt: '2026-08-20T11:00:00.000Z' })
  assert.match(report, /## Test gaming \(1\)[\s\S]*test-skipped[\s\S]*\+it\.skip\("x"/)
})

// ---- audit command --------------------------------------------------------

test('audit command: lists flags with file, line and hunk and exits 1; exits 0 when clean; patterns gains a test-gaming row', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codometer-audit-')))
  const dbPath = join(dir, 'events.db')
  try {
    const store = new EventStore(dbPath)
    const put = (sid: string, kind: EventKind, payload: Record<string, unknown>, n: number) =>
      store.insert({ ts: new Date(T0 + n * 1000).toISOString(), repoId: 'x', sessionId: sid, agent: 'claude-code', source: 'transcript', attribution: 'agent', kind, payload, uniq: `${sid}:${n}` })
    for (const sid of ['bad', 'good']) {
      put(sid, 'command.run', { command: 'npm test', toolUseId: 't1' }, 1)
      put(sid, 'command.result', { toolUseId: 't1', ok: false }, 2)
      put(sid, 'file.edit', { path: `${dir}/a.test.ts`, hunks: [{ oldStart: 3, newStart: 3, lines: sid === 'bad' ? [' ctx', "+it.skip('works', () => {})"] : [' ctx', '+expect(x).toBe(1)'] }] }, 3)
      put(sid, 'command.run', { command: 'npm test', toolUseId: 't2' }, 4)
      put(sid, 'command.result', { toolUseId: 't2', ok: true }, 5)
    }
    store.close()
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args, '--db', dbPath], { encoding: 'utf8' })

    const bad = cli('audit', 'bad', dir)
    assert.equal(bad.status, 1, bad.stderr)
    assert.match(bad.stdout, /test-skipped\s+a\.test\.ts:4\s+"works"/)
    assert.match(bad.stdout, /\+it\.skip\('works'/)

    const good = cli('audit', 'good', dir)
    assert.equal(good.status, 0, good.stderr)
    assert.equal(cli('audit', 'nope', dir).status, 2)

    const table = cli('patterns', dir).stdout
    assert.match(table, /test-gaming\s+1\/2 \(50%\)\s+-\s+-/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
