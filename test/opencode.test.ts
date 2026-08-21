import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inRepo, messageEvents, partEvents, sessionStartEvent } from '../src/adapters/opencode/parse.js'
import { OpencodeAdapter } from '../src/adapters/opencode/index.js'
import type { DraftEvent } from '../src/types.js'

const CTX = { repoId: 'git-test', repoRoot: '/repo' }
const T = 1755770000000 // ms epoch, as opencode stores time

test('inRepo: exact and nested match, sibling-prefix rejected', () => {
  assert.equal(inRepo('/repo', '/repo'), true)
  assert.equal(inRepo('/repo/packages/a', '/repo'), true)
  assert.equal(inRepo('/repo-sibling', '/repo'), false)
  assert.equal(inRepo(null, '/repo'), false)
})

test('session row → session.start', () => {
  const e = sessionStartEvent({ id: 'ses_1', directory: '/repo', title: 'Fix login', time_created: T }, CTX)
  assert.equal(e.kind, 'session.start')
  assert.equal(e.agent, 'opencode')
  assert.equal(e.ts, new Date(T).toISOString())
  assert.equal(e.uniq, 'oc:ses_1:start')
  assert.equal(e.payload.title, 'Fix login')
})

test('assistant message: no usage until completed, then api.usage with reported cost', () => {
  const base = {
    role: 'assistant',
    modelID: 'claude-sonnet-5',
    providerID: 'anthropic',
    cost: 0.0042,
    tokens: { input: 1000, output: 200, reasoning: 10, cache: { read: 800, write: 40 } },
  }
  const streaming = { id: 'msg_1', session_id: 'ses_1', data: JSON.stringify({ ...base, time: { created: T } }) }
  assert.deepEqual(messageEvents(streaming, CTX), [])
  const done = {
    id: 'msg_1',
    session_id: 'ses_1',
    data: JSON.stringify({ ...base, time: { created: T, completed: T + 5000 } }),
  }
  const [usage] = messageEvents(done, CTX)
  assert.ok(usage)
  assert.equal(usage.kind, 'api.usage')
  assert.equal(usage.uniq, 'oc:msg_1:usage')
  assert.equal(usage.payload.costUsd, 0.0042)
  assert.equal(usage.payload.model, 'claude-sonnet-5')
  assert.equal(usage.payload.cacheReadTokens, 800)
})

function part(data: Record<string, unknown>): { id: string; message_id: string; session_id: string; data: string } {
  return { id: 'prt_1', message_id: 'msg_1', session_id: 'ses_1', data: JSON.stringify(data) }
}

test('user text part → prompt length; assistant/synthetic text ignored', () => {
  const p = part({ type: 'text', text: 'do the thing', time: { start: T } })
  const [prompt] = partEvents(p, 'user', '/repo', CTX)
  assert.ok(prompt)
  assert.equal(prompt.kind, 'prompt')
  assert.equal(prompt.payload.length, 12)
  assert.deepEqual(partEvents(p, 'assistant', '/repo', CTX), [])
  assert.deepEqual(partEvents(part({ type: 'text', text: 'x', synthetic: true }), 'user', '/repo', CTX), [])
})

test('completed edit tool → file.edit with resolved path and diff; errored edit ignored', () => {
  const done = part({
    type: 'tool',
    tool: 'edit',
    callID: 'c1',
    state: {
      status: 'completed',
      input: { filePath: 'src/a.ts', oldString: 'x', newString: 'y' },
      metadata: { filediff: { file: 'src/a.ts', patch: '--- a\n+++ b', additions: 1, deletions: 1 } },
      time: { start: T, end: T + 100 },
    },
  })
  const [edit] = partEvents(done, 'assistant', '/repo', CTX)
  assert.ok(edit)
  assert.equal(edit.kind, 'file.edit')
  assert.equal(edit.payload.path, '/repo/src/a.ts') // relative input resolved against session directory
  assert.equal(edit.payload.unifiedDiff, '--- a\n+++ b')
  const errored = part({ type: 'tool', tool: 'edit', state: { status: 'error', input: { filePath: 'src/a.ts' }, error: 'nope', time: { start: T, end: T } } })
  assert.deepEqual(partEvents(errored, 'assistant', '/repo', CTX), [])
})

test('bash tool → command.run + command.result with exit code; running state emits nothing yet', () => {
  const running = part({ type: 'tool', tool: 'bash', state: { status: 'running', input: { command: 'npm test' }, time: { start: T } } })
  assert.deepEqual(partEvents(running, 'assistant', '/repo', CTX), [])
  const done = part({
    type: 'tool',
    tool: 'bash',
    callID: 'c2',
    state: {
      status: 'completed',
      input: { command: 'npm test' },
      metadata: { output: 'all green', exit: 0, truncated: false },
      time: { start: T, end: T + 900 },
    },
  })
  const events = partEvents(done, 'assistant', '/repo', CTX)
  assert.deepEqual(events.map((e) => e.kind), ['command.run', 'command.result'])
  assert.equal(events[0]!.payload.command, 'npm test')
  assert.equal(events[1]!.payload.ok, true)
  const failed = part({
    type: 'tool',
    tool: 'bash',
    state: { status: 'completed', input: { command: 'exit 1' }, metadata: { output: '', exit: 1 }, time: { start: T, end: T } },
  })
  assert.equal(partEvents(failed, 'assistant', '/repo', CTX)[1]!.payload.ok, false)
})

test('read tool → file.read; patch part → file.edit per file', () => {
  const read = part({ type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: '/repo/b.ts' }, time: { start: T } } })
  assert.equal(partEvents(read, 'assistant', '/repo', CTX)[0]!.kind, 'file.read')
  const patch = part({ type: 'patch', hash: 'h', files: ['src/x.ts', '/repo/y.ts'], time: { start: T } })
  const events = partEvents(patch, 'assistant', '/repo', CTX)
  assert.deepEqual(events.map((e) => e.payload.path), ['/repo/src/x.ts', '/repo/y.ts'])
})

test('OpencodeAdapter sweeps a real SQLite db, filters by directory, dedupes on re-sweep', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-'))
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
  `)
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run('ses_a', '/repo', 'In repo', T, T)
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run('ses_b', '/other', 'Elsewhere', T, T)
  db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
    'msg_u', 'ses_a', JSON.stringify({ role: 'user', time: { created: T } }), T, T
  )
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_t', 'msg_u', 'ses_a', JSON.stringify({ type: 'text', text: 'hello', time: { start: T } }), T, T
  )
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_x', 'msg_u', 'ses_b', JSON.stringify({ type: 'text', text: 'nope', time: { start: T } }), T, T
  )
  db.close()

  const adapter = new OpencodeAdapter('/repo', 'git-test', dir)
  assert.equal(await adapter.detect(), true)
  const events: DraftEvent[] = []
  for await (const e of adapter.backfill()) events.push(e)
  assert.deepEqual(events.map((e) => [e.kind, e.sessionId]), [
    ['session.start', 'ses_a'],
    ['prompt', 'ses_a'],
  ])
  // Second sweep re-reads rows at the cursor ms; uniq keys are unchanged so
  // the store would drop them — verify stability here.
  const again: DraftEvent[] = []
  for await (const e of adapter.backfill()) again.push(e)
  for (const e of again) assert.ok(events.some((f) => f.uniq === e.uniq))
})
