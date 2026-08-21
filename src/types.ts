export type AgentName =
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'gemini'
  | 'copilot'
  | 'unknown'

export type EventSource = 'transcript' | 'hook' | 'sse' | 'fs' | 'git'
export type Attribution = 'agent' | 'human' | 'unknown'

export type EventKind =
  | 'session.start'
  | 'session.end'
  | 'prompt'
  | 'file.read'
  | 'file.edit'
  | 'file.write'
  | 'file.delete'
  | 'file.rename'
  | 'command.run'
  | 'command.result'
  | 'commit'
  | 'branch.switch'
  | 'api.usage'
  | 'subagent.start'
  | 'subagent.end'

export interface AgentEvent {
  id: string // ulid, monotonic
  ts: string // ISO-8601
  repoId: string
  sessionId: string | null
  agent: AgentName
  source: EventSource
  attribution: Attribution
  kind: EventKind
  payload: Record<string, unknown>
}

/**
 * A not-yet-stored event. `uniq` is a deterministic natural key so that
 * re-reading the same transcript (backfill after restart) is idempotent:
 * the store does INSERT OR IGNORE on it. FS events pass `null` (always new).
 */
export interface DraftEvent extends Omit<AgentEvent, 'id'> {
  uniq: string | null
}
