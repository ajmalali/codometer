import { execFileSync, spawn } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { computeAnalytics } from '../analytics/analytics.js'
import { ClaudeTranscriptAdapter } from '../adapters/claude/index.js'
import { CodexAdapter } from '../adapters/codex/index.js'
import { OpencodeAdapter } from '../adapters/opencode/index.js'
import type { Adapter } from '../adapters/types.js'
import { detectRepo } from '../repo.js'
import { EventStore } from '../store.js'
import type { AgentEvent } from '../types.js'
import { renderTrialReport, type RunResult } from './report.js'

/** A problem with the trial's inputs or setup that the person can fix; the CLI prints it and exits 1. */
export class TrialError extends Error {}

/** How each agent is started headless: its CLI, and the arguments for a model and a prompt. */
const AGENTS: Record<string, { bin: string; args: (model: string | undefined, prompt: string) => string[] }> = {
  'claude-code': {
    bin: 'claude',
    args: (m, p) => ['-p', '--permission-mode', 'bypassPermissions', ...(m ? ['--model', m] : []), '--', p],
  },
  codex: { bin: 'codex', args: (m, p) => ['exec', '--sandbox', 'workspace-write', ...(m ? ['-m', m] : []), '--', p] },
  opencode: { bin: 'opencode', args: (m, p) => ['run', ...(m ? ['--model', m] : []), '--', p] },
}
export const TRIAL_AGENTS = Object.keys(AGENTS)

export interface TrialOpts {
  /** Git URL or local path. */
  repo: string
  base: string
  reference?: string
  issueFile: string
  verifyScript: string
  agents: string[]
  runs: number
  /** agent → model. */
  models: Record<string, string>
  jobs: number
  outDir: string
  /** Event log the runs' sessions are added to; default `~/.codometer/data/<repoId>.db` of the trial's repo. */
  dbPath?: string
  /** Where agents run and where their sessions are read from (PATH, HOME, CODEX_HOME, XDG_DATA_HOME). */
  env?: NodeJS.ProcessEnv
  log?: (line: string) => void
}

const git = (cwd: string | null, ...args: string[]): string => {
  try {
    return execFileSync('git', cwd ? ['-C', cwd, ...args] : args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (err: any) {
    throw new TrialError(`git ${args.join(' ')} failed: ${String(err.stderr || err.message).trim()}`)
  }
}

interface Exec {
  code: number | null
  error?: Error
}

/** Run a command to completion with its output going to a log file. */
function exec(cmd: string, args: string[], o: { cwd: string; env?: NodeJS.ProcessEnv; log: string }): Promise<Exec> {
  const fd = openSync(o.log, 'w')
  return new Promise<Exec>((done) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', fd, fd] })
    child.on('error', (error) => done({ code: null, error }))
    child.on('close', (code) => done({ code }))
  }).finally(() => closeSync(fd))
}

/** Exit 0 is a pass. A script that cannot be started is an error, not a failure: it would "fail" on every commit. */
async function verify(script: string, cwd: string, log: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const r = await exec(script, [], { cwd, env, log })
  if (r.error) throw new TrialError(`could not run the verify script ${script}: ${r.error.message}`)
  return r.code === 0
}

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? '').split(delimiter).some((d) => {
    try {
      accessSync(join(d, bin), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

function sessionAdapter(agent: string, root: string, repoId: string, env: NodeJS.ProcessEnv): Adapter {
  const home = env.HOME ?? homedir()
  if (agent === 'claude-code') return new ClaudeTranscriptAdapter(root, repoId, join(home, '.claude'))
  if (agent === 'codex') return new CodexAdapter(root, repoId, env.CODEX_HOME || join(home, '.codex'))
  return new OpencodeAdapter(root, repoId, join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode'))
}

/**
 * A full commit id for `rev`. A remote only serves full ids, so a short id, branch or tag is resolved
 * against a scratch copy of its refs, which is deleted before any agent starts.
 */
function resolveRev(source: string, rev: string, scratch: string): string {
  if (existsSync(source)) return git(source, 'rev-parse', '--verify', `${rev}^{commit}`)
  if (/^[0-9a-f]{40}$/i.test(rev)) return rev
  git(null, 'init', '-q', '--bare', scratch)
  try {
    git(scratch, 'fetch', '-q', source, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*')
    return git(scratch, 'rev-parse', '--verify', `${rev}^{commit}`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** A repo of its own holding one commit's history and nothing after it, checked out detached; no run shares refs, stash or history with another. */
function isolatedRepo(source: string, sha: string, dir: string): void {
  git(null, 'init', '-q', dir)
  git(dir, 'fetch', '-q', '--no-tags', source, sha)
  git(dir, 'checkout', '-q', '--detach', 'FETCH_HEAD')
}

export async function runTrial(o: TrialOpts): Promise<RunResult[]> {
  const env = o.env ?? process.env
  const log = o.log ?? (() => {})
  const issue = existsSync(o.issueFile) ? readFileSync(o.issueFile, 'utf8') : null
  if (issue === null) throw new TrialError(`issue file not found: ${o.issueFile}`)
  if (!existsSync(o.verifyScript)) throw new TrialError(`verify script not found: ${o.verifyScript}`)
  for (const a of o.agents) {
    const bin = AGENTS[a]!.bin
    if (!onPath(bin, env)) throw new TrialError(`agent ${a}: \`${bin}\` is not on PATH`)
  }
  if (existsSync(o.outDir) && readdirSync(o.outDir).length) throw new TrialError(`output folder ${o.outDir} is not empty`)
  mkdirSync(o.outDir, { recursive: true })
  const out = realpathSync(o.outDir)
  const script = resolve(o.verifyScript)
  const source = existsSync(o.repo) ? realpathSync(o.repo) : o.repo

  const base = resolveRev(source, o.base, join(out, 'scratch'))
  const reference = o.reference ? resolveRev(source, o.reference, join(out, 'scratch')) : null

  // The script must tell a fix from no fix before any agent is paid for.
  const checks = join(out, 'checks')
  const baseCheck = join(checks, 'base')
  isolatedRepo(source, base, baseCheck)
  if (await verify(script, baseCheck, join(checks, 'base.log'), env)) {
    throw new TrialError(`the verify script passes on the base commit ${base.slice(0, 12)}, so it cannot tell a fix from no fix`)
  }
  if (reference) {
    const dir = join(checks, 'reference')
    isolatedRepo(source, reference, dir)
    if (!(await verify(script, dir, join(checks, 'reference.log'), env))) {
      throw new TrialError(`the verify script fails on the reference fix ${reference.slice(0, 12)}, so it rejects a correct fix`)
    }
  }

  // One event log for the whole trial, keyed by the base check's repo id (each run's repo has its own).
  const repoId = detectRepo(baseCheck).repoId
  const dbPath = o.dbPath ?? join(env.HOME ?? homedir(), '.codometer', 'data', `${repoId}.db`)
  log(`event log ${dbPath}`)
  const store = new EventStore(dbPath)
  // Repos are created one at a time, before any agent starts.
  const plan = o.agents.flatMap((agent) =>
    Array.from({ length: o.runs }, (_, i) => {
      const id = `${agent}-${i + 1}`
      const dir = join(out, 'runs', id)
      const tree = join(dir, 'worktree')
      isolatedRepo(source, base, tree)
      return { agent, id, dir, tree }
    })
  )

  const results: RunResult[] = new Array(plan.length)
  const queue = plan.map((p, i) => ({ p, i }))
  const grade = async (p: (typeof plan)[number]): Promise<RunResult> => {
    const model = o.models[p.agent]
    const started = Date.now()
    const ran = await exec(AGENTS[p.agent]!.bin, AGENTS[p.agent]!.args(model, issue), {
      cwd: p.tree,
      env,
      log: join(p.dir, 'agent.log'),
    })
    const wallMs = Date.now() - started
    // What the agent changed, committed or not, against the base; measure before the verify script adds its own files.
    const names = (...args: string[]) => git(p.tree, ...args, '-z').split('\0').filter(Boolean)
    const filesChanged = [...new Set([...names('diff', '--name-only', base), ...names('ls-files', '--others', '--exclude-standard')])].sort()

    const events: AgentEvent[] = []
    for await (const draft of sessionAdapter(p.agent, p.tree, repoId, env).backfill()) {
      const stored = store.insert(draft)
      if (stored) events.push(stored)
    }
    const a = computeAnalytics(events, Date.now(), { repoRoot: p.tree })
    const kinds = (pick: (s: (typeof a.patterns)[number]) => { kind: string }[]) =>
      [...new Set(a.patterns.flatMap(pick).map((h) => h.kind))].sort()

    const passed = await verify(script, p.tree, join(p.dir, 'verify.log'), env)
    const result: RunResult = {
      run: p.id,
      agent: p.agent,
      model: a.patterns.find((s) => s.model)?.model ?? model ?? null,
      verify: passed ? 'passed' : 'failed',
      // null, never a partial sum, when a request had no price
      costUsd: a.sessions.length && a.sessions.every((s) => s.unpricedRequests === 0) ? a.totalCostUsd : null,
      wallMs,
      filesChanged,
      patterns: kinds((s) => s.patterns),
      testGaming: kinds((s) => s.gaming),
      sessions: a.sessions.map((s) => s.sessionId),
      agentExit: ran.error ? null : ran.code,
    }
    log(`${p.id}: ${result.verify}${ran.error ? ` (agent did not start: ${ran.error.message})` : ''}`)
    return result
  }
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { p, i } = next
      // One run's failure to read its session or list its files must not cost the others their results.
      results[i] = await grade(p).catch((err: Error): RunResult => {
        log(`${p.id}: failed (${err.message})`)
        return { run: p.id, agent: p.agent, model: o.models[p.agent] ?? null, verify: 'failed', costUsd: null, wallMs: 0, filesChanged: [], patterns: [], testGaming: [], sessions: [], agentExit: null, error: err.message }
      })
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(o.jobs, plan.length) }, work))
  } finally {
    store.close()
  }

  writeFileSync(join(out, 'results.jsonl'), results.map((r) => JSON.stringify(r)).join('\n') + '\n')
  writeFileSync(
    join(out, 'report.md'),
    renderTrialReport(results, {
      repo: o.repo,
      base,
      reference,
      issue: o.issueFile,
      verify: o.verifyScript,
      generatedAt: new Date().toISOString(),
    })
  )
  return results
}
