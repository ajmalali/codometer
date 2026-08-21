import { watch, type FSWatcher } from 'chokidar'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DraftEvent } from '../../types.js'
import type { Adapter } from '../types.js'
import {
  inRepo,
  messageEvents,
  messageRole,
  partEvents,
  sessionStartEvent,
  type MessageRow,
  type PartRow,
  type SessionRow,
  type OpencodeCtx,
} from './parse.js'

/**
 * Tails opencode's SQLite store (~/.local/share/opencode/opencode.db — the
 * source of truth since opencode v1.2; WAL mode allows concurrent readers).
 * Rows are updated in place as sessions run, so tailing means re-querying by
 * time_updated cursor; the pure mapping layer only emits events at terminal
 * states and the store's uniq dedupe makes re-reads idempotent.
 *
 * Older opencode installs (pre-v1.2 JSON file trees) are not supported.
 */
export class OpencodeAdapter implements Adapter {
  id = 'opencode-db'
  private dbPath: string
  private ctx: OpencodeCtx
  private db: DatabaseSync | null = null
  private cursors = { session: 0, message: 0, part: 0 }
  private relevant = new Set<string>()
  private irrelevant = new Set<string>()
  private sessionDir = new Map<string, string | null>()
  private roles = new Map<string, 'user' | 'assistant'>()
  private watcher: FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(
    repoRoot: string,
    repoId: string,
    dataDir = process.env.XDG_DATA_HOME
      ? join(process.env.XDG_DATA_HOME, 'opencode')
      : join(homedir(), '.local', 'share', 'opencode')
  ) {
    this.dbPath = join(dataDir, 'opencode.db')
    this.ctx = { repoId, repoRoot }
  }

  get databasePath(): string {
    return this.dbPath
  }

  async detect(): Promise<boolean> {
    return existsSync(this.dbPath) && this.open() !== null
  }

  private open(): DatabaseSync | null {
    if (this.db) return this.db
    if (!existsSync(this.dbPath)) return null
    try {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true })
      this.db.exec('PRAGMA busy_timeout = 5000')
      return this.db
    } catch {
      this.db = null
      return null
    }
  }

  /**
   * One incremental sweep of the three tables. Cursors are inclusive (>=) so
   * a row updated again within the same millisecond is never missed; the
   * resulting re-emits dedupe on uniq.
   */
  private sweep(): DraftEvent[] {
    const db = this.open()
    if (!db) return []
    const out: DraftEvent[] = []
    try {
      const sessions = db
        .prepare('SELECT id, directory, title, time_created, time_updated FROM session WHERE time_updated >= ?')
        .all(this.cursors.session) as unknown as (SessionRow & { time_updated: number })[]
      for (const row of sessions) {
        this.cursors.session = Math.max(this.cursors.session, row.time_updated ?? 0)
        if (this.irrelevant.has(row.id)) continue
        if (!this.relevant.has(row.id)) {
          if (!inRepo(row.directory, this.ctx.repoRoot)) {
            this.irrelevant.add(row.id)
            continue
          }
          this.relevant.add(row.id)
          this.sessionDir.set(row.id, row.directory)
          out.push(sessionStartEvent(row, this.ctx))
        }
      }

      const messages = db
        .prepare('SELECT id, session_id, data, time_updated FROM message WHERE time_updated >= ?')
        .all(this.cursors.message) as unknown as (MessageRow & { time_updated: number })[]
      for (const row of messages) {
        this.cursors.message = Math.max(this.cursors.message, row.time_updated ?? 0)
        if (!this.relevant.has(row.session_id)) continue
        const role = messageRole(row)
        if (role) this.roles.set(row.id, role)
        out.push(...messageEvents(row, this.ctx))
      }

      const parts = db
        .prepare('SELECT id, message_id, session_id, data, time_updated FROM part WHERE time_updated >= ?')
        .all(this.cursors.part) as unknown as (PartRow & { time_updated: number })[]
      for (const row of parts) {
        this.cursors.part = Math.max(this.cursors.part, row.time_updated ?? 0)
        if (!this.relevant.has(row.session_id)) continue
        const role = this.roles.get(row.message_id) ?? this.lookupRole(row.message_id)
        out.push(...partEvents(row, role, this.sessionDir.get(row.session_id) ?? null, this.ctx))
      }
    } catch {
      // Schema drift (older/newer opencode) or a locked read: skip this sweep.
    }
    return out
  }

  /** Parts can arrive in a sweep before their message row was ever cursor-new. */
  private lookupRole(messageId: string): 'user' | 'assistant' | null {
    try {
      const row = this.db
        ?.prepare('SELECT id, session_id, data FROM message WHERE id = ?')
        .get(messageId) as MessageRow | undefined
      if (!row) return null
      const role = messageRole(row)
      if (role) this.roles.set(messageId, role)
      return role
    } catch {
      return null
    }
  }

  async *backfill(): AsyncIterable<DraftEvent> {
    yield* this.sweep()
  }

  subscribe(onEvent: (e: DraftEvent) => void): () => void {
    const drain = () => {
      for (const e of this.sweep()) onEvent(e)
    }
    // The -wal file changes on every commit; a slow interval catches anything
    // the watcher misses (e.g. checkpoints replacing files).
    this.watcher = watch([this.dbPath, this.dbPath + '-wal'], { ignoreInitial: true })
    this.watcher.on('add', drain)
    this.watcher.on('change', drain)
    this.timer = setInterval(drain, 5000)
    this.timer.unref?.()
    return () => {
      void this.watcher?.close()
      this.watcher = null
      if (this.timer) clearInterval(this.timer)
      this.timer = null
      this.db?.close()
      this.db = null
    }
  }
}
