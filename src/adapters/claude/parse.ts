import type { DraftEvent, EventKind } from '../../types.js'

export interface ParseCtx {
  repoId: string
}

/**
 * Turn one transcript JSONL line into zero or more draft events.
 *
 * The transcript schema is undocumented and unstable: everything here is
 * defensive — unknown line types yield nothing, missing fields degrade to
 * skipping the event rather than throwing. `uniq` keys make re-parsing
 * idempotent (the store dedupes on them).
 */
export function parseTranscriptLine(raw: string, ctx: ParseCtx): DraftEvent[] {
  let obj: any
  try {
    obj = JSON.parse(raw)
  } catch {
    return []
  }
  if (!obj || typeof obj !== 'object') return []

  const sessionId: string | null = typeof obj.sessionId === 'string' ? obj.sessionId : null
  const ts: string | null = typeof obj.timestamp === 'string' ? obj.timestamp : null
  const uuid: string | null = typeof obj.uuid === 'string' ? obj.uuid : null
  if (!ts || !sessionId) return []

  const base = {
    ts,
    repoId: ctx.repoId,
    sessionId,
    agent: 'claude-code' as const,
    source: 'transcript' as const,
    attribution: 'agent' as const,
  }
  const out: DraftEvent[] = []
  const emit = (kind: EventKind, uniqSuffix: string, payload: Record<string, unknown>) =>
    out.push({ ...base, kind, uniq: `cc:${sessionId}:${uniqSuffix}`, payload })

  // Session boundary: dedupes to a single event per session via uniq.
  emit('session.start', 'start', {
    cwd: typeof obj.cwd === 'string' ? obj.cwd : undefined,
    version: typeof obj.version === 'string' ? obj.version : undefined,
    gitBranch: typeof obj.gitBranch === 'string' ? obj.gitBranch : undefined,
  })
  // But the boundary should carry the *first* line's timestamp; if this line
  // isn't first, the earlier insert already won — INSERT OR IGNORE handles it
  // as long as backfill reads files top to bottom, which it does.

  const isSidechain = obj.isSidechain === true

  if (obj.type === 'assistant' && obj.message && uuid) {
    const msg = obj.message
    // Per-request token usage. One API request can span several assistant
    // lines with identical usage — dedupe on requestId when present.
    if (msg.usage && typeof msg.usage === 'object') {
      const u = msg.usage
      const reqKey = typeof obj.requestId === 'string' ? obj.requestId : uuid
      emit('api.usage', `usage:${reqKey}`, {
        model: typeof msg.model === 'string' ? msg.model : undefined,
        inputTokens: num(u.input_tokens),
        outputTokens: num(u.output_tokens),
        cacheReadTokens: num(u.cache_read_input_tokens),
        cacheCreationTokens: num(u.cache_creation_input_tokens),
        isSidechain,
      })
    }
    const content = Array.isArray(msg.content) ? msg.content : []
    content.forEach((block: any, i: number) => {
      if (!block || block.type !== 'tool_use' || typeof block.name !== 'string') return
      const input = block.input ?? {}
      const uniqSuffix = `tool:${uuid}:${i}`
      switch (block.name) {
        case 'Read':
          if (typeof input.file_path === 'string')
            emit('file.read', uniqSuffix, { path: input.file_path, isSidechain })
          break
        case 'Bash':
          if (typeof input.command === 'string')
            emit('command.run', uniqSuffix, {
              command: truncate(input.command, 500),
              description: typeof input.description === 'string' ? input.description : undefined,
              toolUseId: typeof block.id === 'string' ? block.id : undefined,
              isSidechain,
            })
          break
        case 'Agent':
        case 'Task':
          emit('subagent.start', uniqSuffix, {
            description: typeof input.description === 'string' ? input.description : undefined,
            isSidechain,
          })
          break
        // Write/Edit/MultiEdit are emitted from their toolUseResult lines,
        // which carry the authoritative structuredPatch.
      }
    })
  }

  if (obj.type === 'user' && uuid) {
    const r = obj.toolUseResult
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      const uniqSuffix = `result:${uuid}`
      if (typeof r.filePath === 'string' && (r.structuredPatch !== undefined || r.type === 'create')) {
        const kind: EventKind = r.type === 'create' ? 'file.write' : 'file.edit'
        emit(kind, uniqSuffix, {
          path: r.filePath,
          hunks: Array.isArray(r.structuredPatch) ? r.structuredPatch : [],
          userModified: r.userModified === true,
          isSidechain,
        })
      } else if (typeof r.stdout === 'string' || typeof r.stderr === 'string') {
        // The toolUseResult carries no exit code; the tool_result content
        // block's is_error is the only deterministic pass/fail signal, and its
        // tool_use_id links the result back to its command.run.
        const blocks = Array.isArray(obj.message?.content) ? obj.message.content : []
        const tr = blocks.find((b: any) => b && b.type === 'tool_result')
        emit('command.result', uniqSuffix, {
          stdout: truncate(str(r.stdout), 2000),
          stderr: truncate(str(r.stderr), 2000),
          interrupted: r.interrupted === true,
          toolUseId: typeof tr?.tool_use_id === 'string' ? tr.tool_use_id : undefined,
          ok: tr ? tr.is_error !== true : undefined,
          isSidechain,
        })
      } else if (typeof r.agentId === 'string') {
        emit('subagent.end', uniqSuffix, {
          agentId: r.agentId,
          status: typeof r.status === 'string' ? r.status : undefined,
          isSidechain,
        })
      }
    } else if (!obj.isMeta && !isSidechain && obj.message) {
      // A real user prompt. Privacy default: record length only, never text.
      const len = promptLength(obj.message.content)
      if (len !== null) emit('prompt', `prompt:${uuid}`, { length: len })
    }
  }

  return out
}

function promptLength(content: unknown): number | null {
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    const texts = content.filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    if (texts.length === 0) return null
    return texts.reduce((n: number, b: any) => n + b.text.length, 0)
  }
  return null
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s
}
