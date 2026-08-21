import type { DraftEvent } from '../types.js'

/**
 * Map one Claude Code hook payload (the JSON the hook command receives on
 * stdin and POSTs to /api/hook) to zero or one draft events.
 *
 * Hooks are deliberately minimal: transcripts are the authoritative source for
 * tool/file/command events (§4 Tier 1), and re-emitting those here would
 * duplicate them under different uniq keys. What hooks add is what transcripts
 * can't say: an authoritative session end, and an instant session start.
 * session.start shares its uniq key with the transcript adapter's, so
 * whichever arrives first wins and the other is ignored by the store.
 */
export function hookToEvent(body: unknown, repoId: string): DraftEvent | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const sessionId = typeof b.session_id === 'string' ? b.session_id : null
  const name = typeof b.hook_event_name === 'string' ? b.hook_event_name : null
  if (!sessionId || !name) return null

  const base = {
    ts: new Date().toISOString(), // hook payloads carry no timestamp
    repoId,
    sessionId,
    agent: 'claude-code' as const,
    source: 'hook' as const,
    attribution: 'agent' as const,
  }

  switch (name) {
    case 'SessionStart':
      return {
        ...base,
        kind: 'session.start',
        uniq: `cc:${sessionId}:start`, // same key as the transcript adapter — dedupes
        payload: {
          cwd: typeof b.cwd === 'string' ? b.cwd : undefined,
          via: 'hook',
          matcher: typeof b.source === 'string' ? b.source : undefined, // startup|resume|clear|compact
        },
      }
    case 'SessionEnd':
      return {
        ...base,
        kind: 'session.end',
        uniq: `cc:${sessionId}:end`,
        payload: {
          reason: typeof b.reason === 'string' ? b.reason : undefined,
        },
      }
    default:
      return null // Ping (installer verification) and anything else: acknowledged, not stored
  }
}
