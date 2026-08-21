import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexFileParser } from '../src/adapters/codex/parse.js'
import { CodexAdapter } from '../src/adapters/codex/index.js'
import type { DraftEvent } from '../src/types.js'

const CTX = { repoId: 'git-test', repoRoot: '/repo', fileKey: 'rollout-2026-08-21T10-00-00-abc' }

function line(type: string, payload: unknown, ts = '2026-08-21T10:00:00.000Z'): string {
  return JSON.stringify({ timestamp: ts, type, payload })
}

const META = line('session_meta', {
  id: 'thread-1',
  timestamp: '2026-08-21T10:00:00.000Z',
  cwd: '/repo',
  originator: 'codex_cli_rs',
  cli_version: '1.2.3',
  source: 'cli',
  model_provider: 'openai',
  git: { branch: 'main' },
})

function parseAll(lines: string[]): DraftEvent[] {
  const p = new CodexFileParser(CTX)
  return lines.flatMap((l) => p.parseLine(l))
}

test('session_meta in repo emits session.start; out of repo rejects the file', () => {
  const events = parseAll([META])
  assert.equal(events.length, 1)
  assert.equal(events[0]!.kind, 'session.start')
  assert.equal(events[0]!.agent, 'codex')
  assert.equal(events[0]!.sessionId, 'thread-1')
  assert.equal(events[0]!.payload.gitBranch, 'main')

  const p = new CodexFileParser(CTX)
  const other = p.parseLine(line('session_meta', { id: 't', cwd: '/elsewhere' }))
  assert.equal(other.length, 0)
  assert.equal(p.rejected, true)
  // /repo-sibling must not match /repo
  const p2 = new CodexFileParser(CTX)
  p2.parseLine(line('session_meta', { id: 't', cwd: '/repo-sibling' }))
  assert.equal(p2.rejected, true)
})

test('bare pre-envelope format (no type key) rejects the file', () => {
  const p = new CodexFileParser(CTX)
  p.parseLine(JSON.stringify({ id: 'old', timestamp: '2025-05-01T00:00:00Z', instructions: null }))
  assert.equal(p.rejected, true)
})

test('token_count uses last_token_usage with cached tokens split out of input', () => {
  const events = parseAll([
    META,
    line('turn_context', { cwd: '/repo', model: 'gpt-5.6-sol', effort: 'medium', summary: 'auto' }),
    line('event_msg', {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 9000, output_tokens: 900 },
        last_token_usage: {
          input_tokens: 1000,
          cached_input_tokens: 800,
          cache_write_input_tokens: 50,
          output_tokens: 200,
          reasoning_output_tokens: 20,
          total_tokens: 1200,
        },
      },
      rate_limits: null,
    }),
  ])
  const usage = events.find((e) => e.kind === 'api.usage')!
  assert.equal(usage.payload.model, 'gpt-5.6-sol')
  assert.equal(usage.payload.inputTokens, 200) // 1000 - 800 cached
  assert.equal(usage.payload.cacheReadTokens, 800)
  assert.equal(usage.payload.cacheCreationTokens, 50)
  assert.equal(usage.payload.outputTokens, 200)
})

test('token_count before any turn_context leaves the model unset (unpriced, never guessed)', () => {
  const events = parseAll([
    META,
    line('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 1 } } }),
  ])
  assert.equal(events.find((e) => e.kind === 'api.usage')!.payload.model, undefined)
})

test('shell function_call + old JSON output format → command.run/result with exit code', () => {
  const events = parseAll([
    META,
    line('response_item', {
      type: 'function_call',
      name: 'shell',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }),
      call_id: 'call-1',
    }),
    line('response_item', {
      type: 'function_call_output',
      call_id: 'call-1',
      output: JSON.stringify({ output: 'ok\n', metadata: { exit_code: 0, duration_seconds: 0.2 } }),
    }),
  ])
  const run = events.find((e) => e.kind === 'command.run')!
  assert.equal(run.payload.command, 'bash -lc npm test')
  assert.equal(run.payload.toolUseId, 'call-1')
  const result = events.find((e) => e.kind === 'command.result')!
  assert.equal(result.payload.ok, true)
  assert.equal(result.payload.stdout, 'ok\n')
})

test('exec_command + new text output format → exit code parsed from header', () => {
  const events = parseAll([
    META,
    line('response_item', {
      type: 'function_call',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'cargo build' }),
      call_id: 'call-2',
    }),
    line('response_item', {
      type: 'function_call_output',
      call_id: 'call-2',
      output: 'Chunk ID: abcd1234abcd1234\nWall time: 1.2 seconds\nProcess exited with code 101\nOutput:\nerror[E0308]',
    }),
  ])
  assert.equal(events.find((e) => e.kind === 'command.run')!.payload.command, 'cargo build')
  assert.equal(events.find((e) => e.kind === 'command.result')!.payload.ok, false)
})

test('patch_apply_end: success emits file events with absolute paths; failure emits nothing', () => {
  const changes = {
    '/repo/src/new.ts': { add: { content: 'x' } },
    '/repo/src/old.ts': { delete: {} },
    '/repo/src/mod.ts': { update: { unified_diff: '--- a\n+++ b\n@@\n-1\n+2' } },
    '/repo/src/was.ts': { update: { unified_diff: '', move_path: '/repo/src/now.ts' } },
  }
  const ok = parseAll([META, line('event_msg', { type: 'patch_apply_end', call_id: 'c', success: true, changes })])
  const kinds = ok.filter((e) => e.kind.startsWith('file.')).map((e) => [e.kind, e.payload.path])
  assert.deepEqual(kinds, [
    ['file.write', '/repo/src/new.ts'],
    ['file.delete', '/repo/src/old.ts'],
    ['file.edit', '/repo/src/mod.ts'],
    ['file.edit', '/repo/src/was.ts'],
    ['file.rename', '/repo/src/now.ts'],
  ])
  const failed = parseAll([META, line('event_msg', { type: 'patch_apply_end', success: false, changes })])
  assert.equal(failed.filter((e) => e.kind.startsWith('file.')).length, 0)
})

test('plain user_message → prompt length; environment_context wrapper ignored', () => {
  const events = parseAll([
    META,
    line('event_msg', { type: 'user_message', message: 'fix the bug', kind: 'plain' }),
    line('event_msg', { type: 'user_message', message: '<environment_context>…</environment_context>', kind: 'environment_context' }),
  ])
  const prompts = events.filter((e) => e.kind === 'prompt')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]!.payload.length, 'fix the bug'.length)
})

test('re-parsing yields identical uniq keys (idempotent backfill)', () => {
  const lines = [META, line('event_msg', { type: 'user_message', message: 'hi', kind: 'plain' })]
  const a = parseAll(lines).map((e) => e.uniq)
  const b = parseAll(lines).map((e) => e.uniq)
  assert.deepEqual(a, b)
})

test('CodexAdapter backfill reads only in-repo rollouts from the day tree', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-'))
  const day = join(home, 'sessions', '2026', '08', '21')
  mkdirSync(day, { recursive: true })
  writeFileSync(
    join(day, 'rollout-2026-08-21T10-00-00-aaaa.jsonl'),
    [META, line('event_msg', { type: 'user_message', message: 'hello', kind: 'plain' })].join('\n') + '\n'
  )
  writeFileSync(
    join(day, 'rollout-2026-08-21T11-00-00-bbbb.jsonl'),
    line('session_meta', { id: 'other', cwd: '/not-this-repo' }) + '\n'
  )
  const adapter = new CodexAdapter('/repo', 'git-test', home)
  assert.equal(await adapter.detect(), true)
  const events: DraftEvent[] = []
  for await (const e of adapter.backfill()) events.push(e)
  assert.deepEqual(
    events.map((e) => e.kind),
    ['session.start', 'prompt']
  )
})
