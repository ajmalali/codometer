import { isAbsolute, resolve } from 'node:path'
import type { DraftEvent, EventKind } from '../../types.js'

export interface CodexParseCtx {
  repoId: string
  /** Absolute repo root; sessions whose cwd is outside it are ignored. */
  repoRoot: string
  /** Stable per-file key for uniq generation (filename base). */
  fileKey: string
}

/**
 * Stateful parser for one Codex CLI rollout file
 * (~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl).
 *
 * Only the enveloped RolloutLine format (Codex ≥ Sept 2025) is supported:
 * `{"timestamp":"...","type":"...","payload":{...}}`. The older bare format
 * records no cwd, so its sessions cannot be attributed to a repo at all —
 * lines without a `type` make the parser reject the whole file.
 *
 * Stateful because rollouts are contextual: the session_meta line decides
 * whether the file belongs to this repo, and the latest turn_context carries
 * the model name that token_count events must be attributed to. State is
 * rebuilt deterministically by re-reading from the top, so backfill after a
 * restart yields identical events (uniq keys are keyed on file + line number).
 */
export class CodexFileParser {
  private ctx: CodexParseCtx
  private lineNo = 0
  private sessionId: string | null = null
  private cwd: string | null = null
  private model: string | undefined
  /** null = undecided (before session_meta), then accept/reject. */
  private relevant: boolean | null = null

  constructor(ctx: CodexParseCtx) {
    this.ctx = ctx
  }

  get rejected(): boolean {
    return this.relevant === false
  }

  parseLine(raw: string): DraftEvent[] {
    this.lineNo++
    if (this.relevant === false) return []
    let obj: any
    try {
      obj = JSON.parse(raw)
    } catch {
      return [] // partial/garbage tail line — tolerated per the writer's own repair logic
    }
    if (!obj || typeof obj !== 'object') return []
    const type: string | null = typeof obj.type === 'string' ? obj.type : null
    const payload: any = obj.payload
    if (!type) {
      // Bare pre-envelope format: no cwd anywhere in the file — not attributable.
      this.relevant = false
      return []
    }
    const ts: string = typeof obj.timestamp === 'string' ? obj.timestamp : new Date().toISOString()

    if (type === 'session_meta' && payload && typeof payload === 'object') {
      const id = typeof payload.id === 'string' ? payload.id : null
      const cwd = typeof payload.cwd === 'string' ? payload.cwd : null
      this.sessionId = id
      this.cwd = cwd
      this.relevant = cwd !== null && inRepo(cwd, this.ctx.repoRoot)
      if (!this.relevant) return []
      return [
        this.event('session.start', ts, `start`, {
          cwd,
          version: str(payload.cli_version),
          gitBranch: str(payload.git?.branch),
          modelProvider: str(payload.model_provider),
          source: str(payload.source),
        }),
      ]
    }

    if (this.relevant !== true) return [] // nothing before an accepted session_meta counts

    switch (type) {
      case 'turn_context': {
        if (payload && typeof payload === 'object') {
          if (typeof payload.model === 'string') this.model = payload.model
          if (typeof payload.cwd === 'string') this.cwd = payload.cwd
        }
        return []
      }
      case 'event_msg':
        return this.parseEventMsg(payload, ts)
      case 'response_item':
        return this.parseResponseItem(payload, ts)
      default:
        return []
    }
  }

  private parseEventMsg(p: any, ts: string): DraftEvent[] {
    if (!p || typeof p !== 'object' || typeof p.type !== 'string') return []
    switch (p.type) {
      case 'user_message': {
        // Privacy default: length only. Instruction/env-context wrappers are
        // not prompts the human typed.
        if (p.kind !== undefined && p.kind !== 'plain') return []
        if (typeof p.message !== 'string') return []
        return [this.event('prompt', ts, `prompt`, { length: p.message.length })]
      }
      case 'token_count': {
        const last = p.info?.last_token_usage
        if (!last || typeof last !== 'object') return []
        const cached = num(last.cached_input_tokens) ?? 0
        const input = num(last.input_tokens) ?? 0
        return [
          this.event('api.usage', ts, `usage`, {
            model: this.model, // from the latest turn_context; absent → unpriced, never guessed
            // OpenAI's input_tokens includes the cached portion; our cost
            // model (like Anthropic's) bills them disjointly.
            inputTokens: Math.max(0, input - cached),
            cacheReadTokens: cached,
            cacheCreationTokens: num(last.cache_write_input_tokens),
            outputTokens: num(last.output_tokens),
          }),
        ]
      }
      case 'patch_apply_end': {
        // The authoritative "files changed" record (legacy history mode):
        // absolute paths, success flag. Failed patches changed nothing.
        if (p.success !== true) return []
        return this.fileChangeEvents(p.changes, ts)
      }
      case 'item_completed': {
        // Paginated history mode: file changes arrive as completed turn items.
        const item = p.item ?? p
        if (item && typeof item === 'object' && item.changes && typeof item.changes === 'object') {
          if (item.status !== undefined && item.status !== 'completed' && item.status !== 'success') return []
          return this.fileChangeEvents(item.changes, ts)
        }
        return []
      }
      default:
        return []
    }
  }

  private parseResponseItem(p: any, ts: string): DraftEvent[] {
    if (!p || typeof p !== 'object' || typeof p.type !== 'string') return []
    switch (p.type) {
      case 'function_call': {
        if (p.name !== 'shell' && p.name !== 'exec_command' && p.name !== 'unified_exec') return []
        const command = commandFromArgs(p.arguments)
        if (!command) return []
        return [
          this.event('command.run', ts, `call`, {
            command: truncate(command, 500),
            toolUseId: str(p.call_id),
          }),
        ]
      }
      case 'local_shell_call': {
        const cmd = p.action?.command
        if (!Array.isArray(cmd)) return []
        return [
          this.event('command.run', ts, `call`, {
            command: truncate(cmd.join(' '), 500),
            toolUseId: str(p.call_id),
          }),
        ]
      }
      case 'function_call_output': {
        const out = outputText(p.output)
        if (out === null) return []
        const exit = exitCode(out)
        return [
          this.event('command.result', ts, `result`, {
            stdout: truncate(exit?.text ?? out, 2000),
            toolUseId: str(p.call_id),
            ok: exit ? exit.code === 0 : undefined,
          }),
        ]
      }
      default:
        return []
    }
  }

  private fileChangeEvents(changes: Record<string, any>, ts: string): DraftEvent[] {
    const out: DraftEvent[] = []
    let i = 0
    for (const [path, change] of Object.entries(changes)) {
      if (!change || typeof change !== 'object') continue
      const abs = isAbsolute(path) ? path : resolve(this.cwd ?? this.ctx.repoRoot, path)
      const idx = i++
      if ('add' in change) {
        out.push(this.event('file.write', ts, `chg:${idx}`, { path: abs }))
      } else if ('delete' in change) {
        out.push(this.event('file.delete', ts, `chg:${idx}`, { path: abs }))
      } else if ('update' in change) {
        const move = str(change.update?.move_path)
        out.push(
          this.event('file.edit', ts, `chg:${idx}`, {
            path: abs,
            unifiedDiff: truncate(str(change.update?.unified_diff) ?? '', 4000),
          })
        )
        if (move) {
          const absMove = isAbsolute(move) ? move : resolve(this.cwd ?? this.ctx.repoRoot, move)
          out.push(this.event('file.rename', ts, `chg:${idx}:mv`, { path: absMove, from: abs }))
        }
      }
    }
    return out
  }

  private event(kind: EventKind, ts: string, suffix: string, payload: Record<string, unknown>): DraftEvent {
    return {
      ts,
      repoId: this.ctx.repoId,
      sessionId: this.sessionId,
      agent: 'codex',
      source: 'transcript',
      attribution: 'agent',
      kind,
      // Line-number keys are stable because rollout files are append-only and
      // state is rebuilt from the top on every (re)read.
      uniq: `cx:${this.ctx.fileKey}:${this.lineNo}:${suffix}`,
      payload: compact(payload),
    }
  }
}

function inRepo(cwd: string, root: string): boolean {
  return cwd === root || cwd.startsWith(root.endsWith('/') ? root : root + '/')
}

/** shell: {"command":["bash","-lc","..."]}; exec_command: {"cmd":"..."}; unified_exec: {"input":[...]} */
function commandFromArgs(argsJson: unknown): string | null {
  if (typeof argsJson !== 'string') return null
  let args: any
  try {
    args = JSON.parse(argsJson)
  } catch {
    return null
  }
  if (!args || typeof args !== 'object') return null
  if (Array.isArray(args.command)) return args.command.join(' ')
  if (typeof args.cmd === 'string') return args.cmd
  if (Array.isArray(args.input)) return args.input.join(' ')
  return null
}

/** function_call_output.output is either a string or an array of content items. */
function outputText(output: unknown): string | null {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    const texts = output
      .filter((b: any) => b && typeof b.text === 'string')
      .map((b: any) => b.text as string)
    return texts.length ? texts.join('\n') : null
  }
  return null
}

/**
 * Exit code across both output eras: old shell outputs are a JSON string with
 * metadata.exit_code; new exec_command outputs are text with a
 * "Process exited with code N" header.
 */
function exitCode(out: string): { code: number; text: string } | null {
  if (out.startsWith('{')) {
    try {
      const parsed = JSON.parse(out)
      if (typeof parsed?.metadata?.exit_code === 'number') {
        return { code: parsed.metadata.exit_code, text: typeof parsed.output === 'string' ? parsed.output : out }
      }
    } catch {
      // fall through to the text form
    }
  }
  const m = out.match(/^Process exited with code (-?\d+)$/m)
  if (m) return { code: parseInt(m[1]!, 10), text: out }
  return null
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s
}

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined))
}
