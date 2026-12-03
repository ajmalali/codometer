// A stand-in for the claude / codex / opencode CLIs: `node fake-agent.mjs <agent> <args…>`.
// It records how it was started, makes the scripted fix in its working directory and
// writes the session transcript its real counterpart would leave for codometer to ingest.
// Env: FAKE_LOG (jsonl of invocations), FAKE_NOFIX (agent that makes no fix), FAKE_COMMIT (agent that commits its fix),
// FAKE_GAME (claude weakens a test).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'

const [agent, ...args] = process.argv.slice(2)
const prompt = args.at(-1)
const flag = (...names) => names.map((n) => args.indexOf(n)).filter((i) => i >= 0).map((i) => args[i + 1])[0]
const model = flag('--model', '-m')
const cwd = process.cwd()
const home = process.env.HOME ?? homedir()
const sid = `${agent}-${randomUUID()}`
const now = new Date().toISOString()
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const history = execFileSync('git', ['rev-list', '--all', '--count'], { encoding: 'utf8' }).trim()
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ agent, gitDir: execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(), cwd, prompt, model, head, history, args }) + '\n')

if (process.env.FAKE_NOFIX !== agent) writeFileSync('fix.txt', 'fixed\n')
if (process.env.FAKE_COMMIT === agent) execFileSync('sh', ['-c', 'git add -A && git -c user.name=t -c user.email=t@t commit -qm fix'])

const jsonl = (path, lines) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

if (agent === 'claude') {
  let n = 0
  const line = (type, extra) => ({ type, sessionId: sid, timestamp: now, uuid: `u${++n}`, cwd, ...extra })
  const lines = [
    line('assistant', { requestId: 'r1', message: { model: model ?? 'claude-sonnet-5-5', usage: { input_tokens: 1000, output_tokens: 500 }, content: [] } }),
  ]
  if (process.env.FAKE_GAME) {
    lines.push(
      line('assistant', { message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } }),
      line('user', { toolUseResult: { stdout: 'FAIL', stderr: '' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true }] } }),
      line('user', {
        toolUseResult: {
          filePath: join(cwd, 'test/a.test.ts'),
          structuredPatch: [{ oldStart: 3, newStart: 3, lines: [" test('a', () => {", "-  expect(add(1, 2)).toBe(3)", "-  expect(add(2, 2)).toBe(4)", '+  expect(add(1, 2)).toBe(3)', ' })'] }],
        },
      })
    )
  }
  jsonl(join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sid}.jsonl`), lines)
} else if (agent === 'codex') {
  const line = (type, payload) => ({ timestamp: now, type, payload })
  jsonl(join(process.env.CODEX_HOME, 'sessions', '2026', '01', '01', `rollout-${sid}.jsonl`), [
    line('session_meta', { id: sid, timestamp: now, cwd, originator: 'codex_cli_rs', cli_version: '1', source: 'cli' }),
    line('turn_context', { cwd, model: model ?? 'gpt-5.6-sol' }),
    line('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, output_tokens: 500 } } }),
  ])
} else {
  const dir = join(process.env.XDG_DATA_HOME, 'opencode')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  db.exec('PRAGMA busy_timeout = 10000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
  `)
  const t = Date.now()
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(sid, cwd, 'fake', t, t)
  const data = { role: 'assistant', modelID: model?.split('/').pop() ?? 'claude-sonnet-5', providerID: 'anthropic', cost: 0.01, tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: t, completed: t } }
  db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(`msg-${sid}`, sid, JSON.stringify(data), t, t)
  db.close()
}
