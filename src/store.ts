import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ulid } from './ids.js'
import type { AgentEvent, DraftEvent } from './types.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  uniq        TEXT UNIQUE,
  ts          TEXT NOT NULL,
  repo_id     TEXT NOT NULL,
  session_id  TEXT,
  agent       TEXT NOT NULL,
  source      TEXT NOT NULL,
  attribution TEXT NOT NULL,
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts, id);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
`

export class EventStore {
  private db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(SCHEMA)
  }

  /** Insert a draft event. Returns the stored event, or null if uniq already existed. */
  insert(draft: DraftEvent): AgentEvent | null {
    const id = ulid(Date.parse(draft.ts) || Date.now())
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO events (id, uniq, ts, repo_id, session_id, agent, source, attribution, kind, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const res = stmt.run(
      id,
      draft.uniq ?? id,
      draft.ts,
      draft.repoId,
      draft.sessionId,
      draft.agent,
      draft.source,
      draft.attribution,
      draft.kind,
      JSON.stringify(draft.payload)
    )
    if (res.changes === 0) return null
    const { uniq: _uniq, ...rest } = draft
    return { id, ...rest }
  }

  list(opts: { limit?: number; afterId?: string; sessionId?: string } = {}): AgentEvent[] {
    const limit = Math.min(opts.limit ?? 1000, 5000)
    const clauses: string[] = []
    const params: string[] = []
    if (opts.afterId) {
      clauses.push('id > ?')
      params.push(opts.afterId)
    }
    if (opts.sessionId) {
      clauses.push('session_id = ?')
      params.push(opts.sessionId)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY ts, id LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[]
    return rows.map(rowToEvent)
  }

  /** Every event, in (ts, id) order — pages internally past the list() cap. */
  all(opts: { sessionId?: string } = {}): AgentEvent[] {
    const out: AgentEvent[] = []
    let afterId: string | undefined
    for (;;) {
      const page = this.list({ limit: 5000, afterId, sessionId: opts.sessionId })
      out.push(...page)
      if (page.length < 5000) return out
      afterId = page[page.length - 1]!.id
    }
  }

  /** Most recent adapter-sourced file event for a path, for FS reconciliation. */
  recentAdapterTouch(repoId: string, path: string, sinceTs: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM events
         WHERE repo_id = ? AND source != 'fs' AND ts >= ?
           AND kind IN ('file.edit','file.write','file.delete','file.rename')
           AND json_extract(payload, '$.path') = ?
         LIMIT 1`
      )
      .get(repoId, sinceTs, path)
    return row !== undefined
  }

  /**
   * Merge fields into a stored event's payload (e.g. the indexer's async
   * astSummary annotation, §5). Returns the updated event, or null if the id
   * is unknown.
   */
  annotate(id: string, patch: Record<string, unknown>): AgentEvent | null {
    const res = this.db
      .prepare(`UPDATE events SET payload = json_patch(payload, ?) WHERE id = ?`)
      .run(JSON.stringify(patch), id)
    if (res.changes === 0) return null
    const row = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as Record<string, unknown> | undefined
    return row ? rowToEvent(row) : null
  }

  counts(): { total: number; byKind: Record<string, number>; sessions: number } {
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n
    const kindRows = this.db.prepare('SELECT kind, COUNT(*) AS n FROM events GROUP BY kind').all() as {
      kind: string
      n: number
    }[]
    const sessions = (
      this.db.prepare('SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE session_id IS NOT NULL').get() as {
        n: number
      }
    ).n
    return { total, byKind: Object.fromEntries(kindRows.map((r) => [r.kind, r.n])), sessions }
  }

  close(): void {
    this.db.close()
  }
}

function rowToEvent(row: Record<string, unknown>): AgentEvent {
  return {
    id: row.id as string,
    ts: row.ts as string,
    repoId: row.repo_id as string,
    sessionId: (row.session_id as string) ?? null,
    agent: row.agent as AgentEvent['agent'],
    source: row.source as AgentEvent['source'],
    attribution: row.attribution as AgentEvent['attribution'],
    kind: row.kind as AgentEvent['kind'],
    payload: JSON.parse(row.payload as string),
  }
}
