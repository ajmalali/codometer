import { spawn } from 'node:child_process'
import type { RawArchMap } from './types.js'
import { ARCH_SCHEMA } from './prompt.js'

/**
 * The one place codometer touches an LLM — by shelling out to the user's own
 * `claude` CLI in headless mode (opt-in, one shot per explicit request). The
 * tool itself still makes zero network calls; auth, model access, and egress
 * are the CLI's, under the user's existing login.
 */

export interface CliResult {
  raw: RawArchMap
  model?: string
}

export interface RunOpts {
  model?: string
  timeoutMs?: number
  /** Injectable for tests. */
  execFile?: (cmd: string, args: string[], stdin: string, timeoutMs: number) => Promise<ExecResult>
}

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  /** Set when the binary itself couldn't be spawned (ENOENT etc.). */
  spawnError?: string
}

const BASE_FLAGS = ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk']
/**
 * `--bare` skips hooks, plugins, CLAUDE.md discovery — and keychain reads, so on
 * macOS it reports "Not logged in" for a subscription login. Only safe when a
 * token is already in the environment; otherwise we take the slower, working path.
 */
const BARE_FLAG = ['--bare']
/** Older CLIs without --json-schema / dontAsk still work with these. */
const MINIMAL_FLAGS = ['-p', '--output-format', 'json']

function envHasToken(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN)
}

export async function runClaudeCli(prompt: string, opts: RunOpts = {}): Promise<CliResult> {
  const exec = opts.execFile ?? execClaude
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const modelArgs = opts.model ? ['--model', opts.model] : []
  const schemaArgs = ['--json-schema', JSON.stringify(ARCH_SCHEMA)]

  const bare = envHasToken() ? BARE_FLAG : []
  let res = await exec('claude', [...bare, ...BASE_FLAGS, ...schemaArgs, ...modelArgs], prompt, timeoutMs)
  if (res.spawnError) {
    throw new Error(
      `could not run the claude CLI (${res.spawnError}) — install Claude Code and make sure \`claude\` is on PATH`
    )
  }
  if (bare.length && /not logged in/i.test(cliErrorText(res))) {
    // The env token turned out not to be usable — retry with keychain reads on.
    res = await exec('claude', [...BASE_FLAGS, ...schemaArgs, ...modelArgs], prompt, timeoutMs)
  }
  if (res.code !== 0 && /unknown|unrecognized|invalid.*(option|argument|value)/i.test(res.stderr + res.stdout)) {
    // Older CLI — drop the newer flags and rely on the prompt's JSON-only rule.
    res = await exec('claude', [...MINIMAL_FLAGS, ...modelArgs], prompt, timeoutMs)
  }
  if (res.code !== 0) {
    let text = cliErrorText(res)
    if (/not logged in/i.test(text)) {
      text += ' — run `claude` in a regular terminal and use /login to sign in.'
    }
    throw new Error(`claude CLI exited with code ${res.code}: ${text}`)
  }
  return parseCliOutput(res.stdout)
}

/** Envelope → raw map: prefer structured_output, fall back to JSON in `result`. */
export function parseCliOutput(stdout: string): CliResult {
  let envelope: Record<string, unknown>
  try {
    envelope = JSON.parse(stdout) as Record<string, unknown>
  } catch {
    // Some configurations print plain text — treat the whole output as the answer.
    return { raw: coerceRawMap(extractJson(stdout)) }
  }
  if (envelope.is_error === true) {
    throw new Error(typeof envelope.result === 'string' ? envelope.result : 'claude CLI reported an error')
  }
  const model = typeof envelope.model === 'string' ? envelope.model : undefined
  const structured = envelope.structured_output
  if (structured && typeof structured === 'object') {
    return { raw: coerceRawMap(structured), ...(model !== undefined ? { model } : {}) }
  }
  if (typeof envelope.result === 'string') {
    return { raw: coerceRawMap(extractJson(envelope.result)), ...(model !== undefined ? { model } : {}) }
  }
  throw new Error('claude CLI returned no usable output')
}

/** Pull the first JSON object out of free text (fences, prose framing, …). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    /* fall through */
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim())
    } catch {
      /* fall through */
    }
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      /* fall through */
    }
  }
  throw new Error('model output contained no parseable JSON object')
}

function coerceRawMap(value: unknown): RawArchMap {
  if (typeof value !== 'object' || value === null || !Array.isArray((value as RawArchMap).modules)) {
    throw new Error('model output is not an architecture map (missing "modules" array)')
  }
  const v = value as Record<string, unknown>
  return { summary: typeof v.summary === 'string' ? v.summary : '', modules: (v as unknown as RawArchMap).modules }
}

function cliErrorText(res: ExecResult): string {
  try {
    const envelope = JSON.parse(res.stdout) as Record<string, unknown>
    if (typeof envelope.result === 'string') return envelope.result.slice(0, 500)
  } catch {
    /* not an envelope */
  }
  return (res.stderr || res.stdout).trim().slice(0, 500) || 'no output'
}

function execClaude(cmd: string, args: string[], stdin: string, timeoutMs: number): Promise<ExecResult> {
  // Drop nested-session markers so a codometer launched from inside a Claude
  // Code terminal doesn't make the child CLI think it's a nested session.
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k === 'CLAUDECODE' || k === 'CLAUDE_PID') continue
    // CLAUDE_CODE_OAUTH_TOKEN is auth, not a nested-session marker — keep it.
    if (k.startsWith('CLAUDE_CODE_') && k !== 'CLAUDE_CODE_OAUTH_TOKEN') continue
    env[k] = v
  }
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env })
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (r: ExecResult) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(r)
      }
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done({ code: null, stdout, stderr: `${stderr}\ntimed out after ${Math.round(timeoutMs / 1000)}s` })
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
    child.on('error', (err) => done({ code: null, stdout, stderr, spawnError: err.message }))
    child.on('close', (code) => done({ code, stdout, stderr }))
    child.stdin.on('error', () => {}) // EPIPE when the CLI dies before reading stdin
    child.stdin.end(stdin)
  })
}
