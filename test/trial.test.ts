import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventStore } from '../src/store.js'
import type { RunResult } from '../src/trial/report.js'
import { renderTrialReport } from '../src/trial/report.js'
import { runTrial, TrialError, type TrialOpts } from '../src/trial/run.js'

const FAKE = new URL('./fixtures/fake-agent.mjs', import.meta.url).pathname
const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const ISSUE = '- starts with a dash\nadd() returns the wrong sum'

const sh = (cwd: string, script: string) => execFileSync('sh', ['-c', script], { cwd, encoding: 'utf8' }).trim()

/**
 * A repo with a base commit (the bug) and a later fix commit, a verify script that passes only when
 * fix.txt says "fixed", and fake claude/codex/opencode executables first on PATH.
 */
function setup(extraEnv: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trial-')))
  const repo = join(dir, 'source')
  mkdirSync(join(repo, 'test'), { recursive: true })
  writeFileSync(join(repo, 'test/a.test.ts'), "test('a', () => {})\n")
  const git = (m: string) => sh(repo, `git init -q 2>/dev/null; git add -A && git -c user.name=t -c user.email=t@t commit -qm ${m} && git rev-parse HEAD`)
  const base = git('bug')
  writeFileSync(join(repo, 'fix.txt'), 'fixed\n')
  const fix = git('fix')

  const verify = join(dir, 'verify.sh')
  writeFileSync(verify, '#!/bin/sh\necho "checking $(pwd)"\ngrep -q fixed fix.txt\n')
  chmodSync(verify, 0o755)
  const issue = join(dir, 'issue.md')
  writeFileSync(issue, ISSUE)

  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const name of ['claude', 'codex', 'opencode']) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${name} "$@"\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const fakeLog = join(dir, 'fake.log')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: join(dir, 'home'),
    CODEX_HOME: join(dir, 'home', '.codex'),
    XDG_DATA_HOME: join(dir, 'xdg'),
    FAKE_LOG: fakeLog,
    ...extraEnv,
  }
  const invocations = () =>
    existsSync(fakeLog) ? readFileSync(fakeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  const opts = (o: Partial<TrialOpts> = {}): TrialOpts => ({
    repo,
    base,
    issueFile: issue,
    verifyScript: verify,
    agents: ['claude-code'],
    runs: 1,
    models: {},
    jobs: 1,
    outDir: join(dir, 'out'),
    dbPath: join(dir, 'events.db'),
    env,
    ...o,
  })
  return { dir, repo, base, fix, verify, issue, env, opts, invocations }
}

test('trial runs one agent headless in a fresh worktree at the base and prints passed', () => {
  const t = setup()
  const cli = spawnSync(
    process.execPath,
    ['--import', 'tsx', CLI, 'trial', '--repo', t.repo, '--base', t.base, '--issue', t.issue, '--verify', t.verify, '--agents', 'claude-code', '--out', join(t.dir, 'out'), '--db', join(t.dir, 'events.db')],
    { env: t.env, encoding: 'utf8' }
  )

  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /claude-code-1: passed/)
  const [run] = t.invocations()
  assert.equal(run.cwd, join(t.dir, 'out/runs/claude-code-1/worktree'))
  assert.equal(run.head, t.base) // checked out at the base, not at the later fix
  assert.equal(run.history, '1') // the fix commit is not in the clone the agent can see
  assert.equal(run.prompt, ISSUE) // the issue text, verbatim, even though it starts with a dash
  assert.match(readFileSync(join(t.dir, 'out/runs/claude-code-1/verify.log'), 'utf8'), /checking .*claude-code-1\/worktree/)
})

test('trial stops before any agent when the verify script on the base passes, or fails on the reference', async () => {
  const t = setup()
  const passing = join(t.dir, 'always.sh')
  writeFileSync(passing, '#!/bin/sh\nexit 0\n')
  chmodSync(passing, 0o755)

  await assert.rejects(runTrial(t.opts({ verifyScript: passing })), (e: Error) => e instanceof TrialError && /passes on the base commit/.test(e.message))
  // The base itself is a "fix" the script rejects.
  await assert.rejects(runTrial(t.opts({ reference: t.base, outDir: join(t.dir, 'out2') })), (e: Error) => e instanceof TrialError && /fails on the reference fix/.test(e.message))
  assert.deepEqual(t.invocations(), [])
})

test('several agents each run in their own worktree with the same prompt and their own model', async () => {
  const t = setup({ FAKE_NOFIX: 'codex' })
  const results = await runTrial(
    t.opts({
      agents: ['claude-code', 'codex', 'opencode'],
      runs: 2,
      jobs: 2,
      reference: t.fix,
      models: { 'claude-code': 'claude-sonnet-5-5', codex: 'gpt-5.6-sol', opencode: 'anthropic/claude-sonnet-5' },
    })
  )

  const calls = t.invocations()
  assert.equal(calls.length, 6)
  assert.equal(new Set(calls.map((c) => c.cwd)).size, 6)
  assert.equal(new Set(calls.map((c) => c.gitDir)).size, 6) // no shared refs or stash between runs
  assert.deepEqual([...new Set(calls.map((c) => c.prompt))], [ISSUE])
  assert.deepEqual(
    Object.fromEntries(calls.map((c) => [c.agent, c.model])),
    { claude: 'claude-sonnet-5-5', codex: 'gpt-5.6-sol', opencode: 'anthropic/claude-sonnet-5' }
  )
  assert.deepEqual(
    results.map((r) => [r.run, r.verify, r.model]),
    [
      ['claude-code-1', 'passed', 'claude-sonnet-5-5'],
      ['claude-code-2', 'passed', 'claude-sonnet-5-5'],
      ['codex-1', 'failed', 'gpt-5.6-sol'],
      ['codex-2', 'failed', 'gpt-5.6-sol'],
      ['opencode-1', 'passed', 'claude-sonnet-5'],
      ['opencode-2', 'passed', 'claude-sonnet-5'],
    ]
  )
})

test('trial resolves a short base commit on a URL repo', async () => {
  const t = setup()
  const results = await runTrial(t.opts({ repo: `file://${t.repo}`, base: t.base.slice(0, 7), reference: t.fix.slice(0, 7) }))

  assert.deepEqual(results.map((r) => [r.run, r.verify]), [['claude-code-1', 'passed']])
  assert.equal(t.invocations()[0].head, t.base)
})

test('report.md and results.jsonl give one graded line per run, and the sessions land in the event log', async () => {
  const t = setup({ FAKE_GAME: '1', FAKE_COMMIT: 'codex' })
  const results = await runTrial(t.opts({ agents: ['claude-code', 'codex'] }))

  const lines: RunResult[] = readFileSync(join(t.dir, 'out/results.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines, results)
  const [claude, codex] = lines as [RunResult, RunResult]
  assert.deepEqual(
    [claude.agent, claude.model, claude.verify, claude.filesChanged, claude.testGaming],
    ['claude-code', 'claude-sonnet-5-5', 'passed', ['fix.txt'], ['assertion-weakened']]
  )
  assert.ok(Math.abs(claude.costUsd! - 0.007) < 1e-9) // 1000 in + 500 out at $2 / $10 per million
  assert.ok(claude.wallMs >= 0)
  // codex committed its fix, so the working tree is clean: files still count against the base
  assert.deepEqual([codex.agent, codex.testGaming, codex.costUsd! > 0, codex.filesChanged], ['codex', [], true, ['fix.txt']])

  const report = readFileSync(join(t.dir, 'out/report.md'), 'utf8')
  assert.match(report, /\| claude-code \| claude-sonnet-5-5 \| 1 \| 1\/1 \| \$0\.0070 \|/)
  assert.match(report, /\| claude-code-1 \| claude-sonnet-5-5 \| passed \| \$0\.0070 \|.*assertion-weakened \|/)

  const store = new EventStore(join(t.dir, 'events.db'))
  const sessions = new Set(store.all().map((e) => e.sessionId))
  store.close()
  assert.ok(lines.every((l) => l.sessions.length === 1 && sessions.has(l.sessions[0]!)))
})

test('unpriced: a run whose model has no price has null cost and reads "unpriced" in the report', async () => {
  const t = setup()
  const results = await runTrial(t.opts({ models: { 'claude-code': 'mystery-model-1' } }))

  const line: RunResult = JSON.parse(readFileSync(join(t.dir, 'out/results.jsonl'), 'utf8').trim())
  assert.equal(line.costUsd, null)
  assert.equal(results[0]!.costUsd, null)
  const report = readFileSync(join(t.dir, 'out/report.md'), 'utf8')
  assert.match(report, /\| claude-code \| mystery-model-1 \| 1 \| 1\/1 \| unpriced \|/)
  assert.match(report, /\| claude-code-1 \| mystery-model-1 \| passed \| unpriced \|/)
})

test('unpriced: an agent row mixing priced and unpriced runs counts the unpriced ones instead of averaging them as 0', () => {
  const run = (n: number, costUsd: number | null): RunResult => ({
    run: `a-${n}`, agent: 'a', model: 'm', verify: 'passed', costUsd, wallMs: 0,
    filesChanged: [], patterns: [], testGaming: [], sessions: [], agentExit: 0,
  })
  const meta = { repo: 'r', base: 'b', reference: null, issue: 'i', verify: 'v', generatedAt: 'now' }
  const report = renderTrialReport([run(1, 0.02), run(2, null)], meta)
  assert.match(report, /\| a \| m \| 2 \| 2\/2 \| \$0\.0200 \(1 unpriced\) \|/)
})
