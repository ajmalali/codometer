import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hookToEvent } from '../src/hooks/ingest.js'
import { withCodometerHooks, withoutCodometerHooks, hookCommand } from '../src/hooks/install.js'
import { EventStore } from '../src/store.js'

test('SessionStart hook maps to session.start with the transcript-shared uniq', () => {
  const e = hookToEvent(
    { session_id: 'sess-1', hook_event_name: 'SessionStart', cwd: '/repo', source: 'startup' },
    'git-test'
  )
  assert.ok(e)
  assert.equal(e.kind, 'session.start')
  assert.equal(e.uniq, 'cc:sess-1:start')
  assert.equal(e.source, 'hook')
  assert.equal(e.agent, 'claude-code')
  assert.equal(e.payload.cwd, '/repo')
})

test('SessionEnd hook maps to session.end', () => {
  const e = hookToEvent({ session_id: 'sess-1', hook_event_name: 'SessionEnd', reason: 'exit' }, 'git-test')
  assert.ok(e)
  assert.equal(e.kind, 'session.end')
  assert.equal(e.uniq, 'cc:sess-1:end')
  assert.equal(e.payload.reason, 'exit')
})

test('Ping, unknown events, and malformed bodies are ignored', () => {
  assert.equal(hookToEvent({ session_id: 'x', hook_event_name: 'Ping' }, 'r'), null)
  assert.equal(hookToEvent({ session_id: 'x', hook_event_name: 'PostToolUse', tool_name: 'Bash' }, 'r'), null)
  assert.equal(hookToEvent({ hook_event_name: 'SessionStart' }, 'r'), null) // no session_id
  assert.equal(hookToEvent('nope', 'r'), null)
  assert.equal(hookToEvent(null, 'r'), null)
})

test('hook session.start dedupes against the transcript adapter via uniq', () => {
  const store = new EventStore(':memory:')
  const hook = hookToEvent({ session_id: 'sess-1', hook_event_name: 'SessionStart' }, 'git-test')!
  assert.ok(store.insert(hook))
  // Transcript adapter later emits the same session boundary — must be ignored.
  assert.equal(
    store.insert({ ...hook, source: 'transcript', payload: { cwd: '/repo' }, uniq: 'cc:sess-1:start' }),
    null
  )
  assert.equal(store.counts().total, 1)
  store.close()
})

test('withCodometerHooks is idempotent and preserves foreign entries', () => {
  const foreign = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }
  const once = withCodometerHooks({ hooks: { SessionStart: [foreign] } }, 4666)
  const twice = withCodometerHooks(once, 4666)
  assert.deepEqual(once, twice)
  assert.equal(twice.hooks!.SessionStart!.length, 2)
  assert.deepEqual(twice.hooks!.SessionStart![0], foreign)
  assert.ok(twice.hooks!.SessionStart![1]!.hooks[0]!.command.includes('/api/hook'))
  assert.ok(twice.hooks!.SessionEnd)
})

test('re-install with a different port replaces the old entry', () => {
  const next = withCodometerHooks(withCodometerHooks({}, 4666), 5000)
  assert.equal(next.hooks!.SessionStart!.length, 1)
  assert.ok(next.hooks!.SessionStart![0]!.hooks[0]!.command.includes(':5000'))
})

test('withoutCodometerHooks strips only our entries', () => {
  const foreign = { hooks: [{ type: 'command', command: 'echo hi' }] }
  const installed = withCodometerHooks({ hooks: { Stop: [foreign] }, other: 'kept' }, 4666)
  const removed = withoutCodometerHooks(installed)
  assert.deepEqual(removed.hooks, { Stop: [foreign] })
  assert.equal(removed.other, 'kept')
  // Removing from a settings object that only had ours drops the hooks key.
  assert.equal(withoutCodometerHooks(withCodometerHooks({}, 4666)).hooks, undefined)
})

test('hook command is non-blocking by construction', () => {
  const cmd = hookCommand(4666)
  assert.ok(cmd.includes('-m 2'))
  assert.ok(cmd.endsWith('|| true'))
})
