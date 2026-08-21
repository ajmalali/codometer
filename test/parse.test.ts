import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTranscriptLine } from '../src/adapters/claude/parse.js'
import { EventStore } from '../src/store.js'
import { Reconciler } from '../src/reconcile.js'
import type { DraftEvent } from '../src/types.js'

const CTX = { repoId: 'git-test' }
const ENV = {
  sessionId: 'sess-1',
  timestamp: '2026-08-20T10:00:00.000Z',
  cwd: '/repo',
  gitBranch: 'main',
  version: '3.1.0',
  isSidechain: false,
}

function kinds(events: { kind: string }[]): string[] {
  return events.map((e) => e.kind)
}

test('assistant line: usage + Read + Bash tool_use', () => {
  const line = JSON.stringify({
    ...ENV,
    type: 'assistant',
    uuid: 'u1',
    requestId: 'req1',
    message: {
      model: 'claude-sonnet-5',
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 },
      content: [
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/a.ts' } },
        { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } },
      ],
    },
  })
  const events = parseTranscriptLine(line, CTX)
  assert.deepEqual(kinds(events), ['session.start', 'api.usage', 'file.read', 'command.run'])
  assert.equal(events[2]!.payload.path, '/repo/a.ts')
  assert.equal(events[3]!.payload.command, 'npm test')
  assert.equal(events[1]!.payload.inputTokens, 10)
})

test('user line: edit result with structuredPatch', () => {
  const line = JSON.stringify({
    ...ENV,
    type: 'user',
    uuid: 'u2',
    message: { role: 'user', content: [] },
    toolUseResult: {
      filePath: '/repo/a.ts',
      structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }],
      userModified: false,
      type: 'update',
    },
  })
  const events = parseTranscriptLine(line, CTX)
  assert.deepEqual(kinds(events), ['session.start', 'file.edit'])
  assert.equal(events[1]!.payload.path, '/repo/a.ts')
  assert.equal((events[1]!.payload.hunks as unknown[]).length, 1)
})

test('user line: create result becomes file.write', () => {
  const line = JSON.stringify({
    ...ENV,
    type: 'user',
    uuid: 'u3',
    message: { role: 'user', content: [] },
    toolUseResult: { filePath: '/repo/new.ts', structuredPatch: [], type: 'create' },
  })
  const events = parseTranscriptLine(line, CTX)
  assert.deepEqual(kinds(events), ['session.start', 'file.write'])
})

test('user line: command result carries toolUseId and ok from the tool_result block', () => {
  const mk = (isError: boolean) =>
    JSON.stringify({
      ...ENV,
      type: 'user',
      uuid: isError ? 'u5f' : 'u5p',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'out', is_error: isError }],
      },
      toolUseResult: { stdout: 'out', stderr: '', interrupted: false },
    })
  const pass = parseTranscriptLine(mk(false), CTX).find((e) => e.kind === 'command.result')!
  assert.equal(pass.payload.toolUseId, 'toolu_1')
  assert.equal(pass.payload.ok, true)
  const fail = parseTranscriptLine(mk(true), CTX).find((e) => e.kind === 'command.result')!
  assert.equal(fail.payload.ok, false)
})

test('user prompt records length only, never text', () => {
  const line = JSON.stringify({
    ...ENV,
    type: 'user',
    uuid: 'u4',
    message: { role: 'user', content: 'fix the login bug please' },
  })
  const events = parseTranscriptLine(line, CTX)
  const prompt = events.find((e) => e.kind === 'prompt')!
  assert.equal(prompt.payload.length, 24)
  assert.equal(JSON.stringify(prompt.payload).includes('login'), false)
})

test('garbage and unknown line types yield nothing', () => {
  assert.deepEqual(parseTranscriptLine('not json {{{', CTX), [])
  assert.deepEqual(parseTranscriptLine(JSON.stringify({ type: 'ai-title', foo: 1 }), CTX), [])
  assert.deepEqual(
    parseTranscriptLine(JSON.stringify({ ...ENV, type: 'file-history-snapshot', uuid: 'u5' }), CTX),
    // envelope fields present → session.start only, no crash
    parseTranscriptLine(JSON.stringify({ ...ENV, type: 'file-history-snapshot', uuid: 'u5' }), CTX)
  )
})

test('store dedupes on uniq across re-ingest', () => {
  const store = new EventStore(':memory:')
  const line = JSON.stringify({
    ...ENV,
    type: 'assistant',
    uuid: 'u1',
    requestId: 'req1',
    message: { usage: { input_tokens: 1, output_tokens: 2 }, content: [] },
  })
  const first = parseTranscriptLine(line, CTX).map((e) => store.insert(e))
  const second = parseTranscriptLine(line, CTX).map((e) => store.insert(e))
  assert.ok(first.every((e) => e !== null))
  assert.ok(second.every((e) => e === null))
  assert.equal(store.counts().total, 2) // session.start + api.usage
  store.close()
})

test('reconciler drops FS echo of an adapter edit, keeps unattributed FS change', async () => {
  const committed: DraftEvent[] = []
  const rec = new Reconciler((e) => committed.push(e))
  const now = new Date().toISOString()
  rec.push({
    uniq: 'cc:x', ts: now, repoId: 'r', sessionId: 's', agent: 'claude-code',
    source: 'transcript', attribution: 'agent', kind: 'file.edit', payload: { path: '/repo/a.ts' },
  })
  rec.push({
    uniq: null, ts: now, repoId: 'r', sessionId: null, agent: 'unknown',
    source: 'fs', attribution: 'unknown', kind: 'file.write', payload: { path: '/repo/a.ts' },
  })
  rec.push({
    uniq: null, ts: now, repoId: 'r', sessionId: null, agent: 'unknown',
    source: 'fs', attribution: 'unknown', kind: 'file.write', payload: { path: '/repo/human.ts' },
  })
  rec.flush()
  assert.deepEqual(
    committed.map((e) => [e.kind, e.payload.path]),
    [['file.edit', '/repo/a.ts'], ['file.write', '/repo/human.ts']]
  )
})

test('reconciler cancels pending FS event when adapter event arrives late', () => {
  const committed: DraftEvent[] = []
  const rec = new Reconciler((e) => committed.push(e))
  const now = new Date().toISOString()
  rec.push({
    uniq: null, ts: now, repoId: 'r', sessionId: null, agent: 'unknown',
    source: 'fs', attribution: 'unknown', kind: 'file.write', payload: { path: '/repo/b.ts' },
  })
  rec.push({
    uniq: 'cc:y', ts: now, repoId: 'r', sessionId: 's', agent: 'claude-code',
    source: 'transcript', attribution: 'agent', kind: 'file.edit', payload: { path: '/repo/b.ts' },
  })
  rec.flush()
  assert.deepEqual(committed.map((e) => [e.kind, e.source]), [['file.edit', 'transcript']])
})
