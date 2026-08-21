import { isAbsolute, resolve } from 'node:path'
import type { DraftEvent, EventKind } from '../../types.js'

export interface OpencodeCtx {
  repoId: string
  repoRoot: string
}

/**
 * Pure mapping from opencode's SQLite rows (≥ v1.2, the current storage
 * generation) to draft events. Rows are mutated in place as a session runs,
 * so events are only emitted at terminal states — a completed/errored tool, a
 * completed assistant message — and carry uniq keys so re-reading an updated
 * row is idempotent.
 */

export function inRepo(directory: unknown, root: string): boolean {
  if (typeof directory !== 'string') return false
  return directory === root || directory.startsWith(root.endsWith('/') ? root : root + '/')
}

export interface SessionRow {
  id: string
  directory: string | null
  title: string | null
  time_created: number | null
}

export function sessionStartEvent(row: SessionRow, ctx: OpencodeCtx): DraftEvent {
  return event(ctx, row.id, 'session.start', row.time_created, `oc:${row.id}:start`, {
    cwd: row.directory ?? undefined,
    title: typeof row.title === 'string' ? truncate(row.title, 200) : undefined,
  })
}

export interface MessageRow {
  id: string
  session_id: string
  data: string // JSON: the Message object minus id/sessionID
}

/** role of the message, for attributing its parts; null if unparseable. */
export function messageRole(row: MessageRow): 'user' | 'assistant' | null {
  const d = parse(row.data)
  return d?.role === 'user' || d?.role === 'assistant' ? d.role : null
}

export function messageEvents(row: MessageRow, ctx: OpencodeCtx): DraftEvent[] {
  const d = parse(row.data)
  if (!d || d.role !== 'assistant') return []
  // Tokens/cost accumulate while the message streams; only the completed
  // message carries the final numbers.
  if (typeof d.time?.completed !== 'number') return []
  const tk = d.tokens ?? {}
  return [
    event(ctx, row.session_id, 'api.usage', d.time.completed, `oc:${row.id}:usage`, {
      model: str(d.modelID),
      provider: str(d.providerID),
      inputTokens: num(tk.input),
      outputTokens: num(tk.output),
      reasoningTokens: num(tk.reasoning),
      cacheReadTokens: num(tk.cache?.read),
      cacheCreationTokens: num(tk.cache?.write),
      // opencode prices the request itself; analytics prefers this over the
      // bundled table.
      costUsd: num(d.cost),
    }),
  ]
}

export interface PartRow {
  id: string
  message_id: string
  session_id: string
  data: string // JSON: the Part object minus id/sessionID/messageID
}

export function partEvents(
  row: PartRow,
  role: 'user' | 'assistant' | null,
  directory: string | null,
  ctx: OpencodeCtx
): DraftEvent[] {
  const d = parse(row.data)
  if (!d || typeof d.type !== 'string') return []
  const abs = (p: unknown): string | null => {
    if (typeof p !== 'string' || p.length === 0) return null
    return isAbsolute(p) ? p : resolve(directory ?? ctx.repoRoot, p)
  }
  const uniq = (suffix: string) => `oc:${row.id}:${suffix}`

  switch (d.type) {
    case 'text': {
      // Privacy default: prompt length only, and only real human input.
      if (role !== 'user' || d.synthetic === true || d.ignored === true) return []
      if (typeof d.text !== 'string') return []
      return [event(ctx, row.session_id, 'prompt', d.time?.start ?? d.time?.created, uniq('prompt'), { length: d.text.length })]
    }
    case 'patch': {
      // apply_patch result: {hash, files: [paths]} — paths may be relative.
      if (!Array.isArray(d.files)) return []
      return d.files.flatMap((f: unknown, i: number) => {
        const path = abs(f)
        return path ? [event(ctx, row.session_id, 'file.edit', d.time?.start, uniq(`patch:${i}`), { path })] : []
      })
    }
    case 'tool':
      break // handled below
    default:
      return []
  }

  const state = d.state
  if (!state || typeof state !== 'object') return []
  const done = state.status === 'completed'
  const failed = state.status === 'error'
  if (!done && !failed) return [] // pending/running rows will be re-read at their terminal state
  const input = state.input ?? {}
  const meta = state.metadata ?? {}
  const startTs = state.time?.start
  const endTs = state.time?.end

  switch (d.tool) {
    case 'read': {
      const path = abs(input.filePath)
      return done && path ? [event(ctx, row.session_id, 'file.read', startTs, uniq('read'), { path })] : []
    }
    case 'edit': {
      const path = abs(input.filePath)
      if (!done || !path) return [] // an errored edit changed nothing
      return [
        event(ctx, row.session_id, 'file.edit', endTs ?? startTs, uniq('edit'), {
          path,
          unifiedDiff: typeof meta.filediff?.patch === 'string' ? truncate(meta.filediff.patch, 4000) : undefined,
        }),
      ]
    }
    case 'write': {
      const path = abs(input.filePath)
      return done && path ? [event(ctx, row.session_id, 'file.write', endTs ?? startTs, uniq('write'), { path })] : []
    }
    case 'bash': {
      if (typeof input.command !== 'string') return []
      const out: DraftEvent[] = [
        event(ctx, row.session_id, 'command.run', startTs, uniq('run'), {
          command: truncate(input.command, 500),
          toolUseId: str(d.callID),
        }),
      ]
      out.push(
        event(ctx, row.session_id, 'command.result', endTs ?? startTs, uniq('result'), {
          stdout: typeof meta.output === 'string' ? truncate(meta.output, 2000) : undefined,
          toolUseId: str(d.callID),
          ok: failed ? false : typeof meta.exit === 'number' ? meta.exit === 0 : true,
        })
      )
      return out
    }
    case 'task': {
      return [
        event(ctx, row.session_id, 'subagent.start', startTs, uniq('task'), {
          description: str(input.description),
        }),
      ]
    }
    default:
      return []
  }
}

function event(
  ctx: OpencodeCtx,
  sessionId: string,
  kind: EventKind,
  tsMs: unknown,
  uniq: string,
  payload: Record<string, unknown>
): DraftEvent {
  const ms = typeof tsMs === 'number' && Number.isFinite(tsMs) ? tsMs : Date.now()
  return {
    ts: new Date(ms).toISOString(),
    repoId: ctx.repoId,
    sessionId,
    agent: 'opencode',
    source: 'transcript',
    attribution: 'agent',
    kind,
    uniq,
    payload: Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined)),
  }
}

function parse(raw: string): any {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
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
