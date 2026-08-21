import type { AgentEvent } from '../types.js'

/**
 * Pure replay core (§4: the renderer is a pure function of (index, events, t)).
 *
 * `computeScene(events, t, opts)` folds the event log up to time `t` into the
 * state the map renders: per-file heat (accumulates on touches, decays
 * exponentially), per-file churn counts (drives extrusion height), and
 * per-session cursor / trail / activity. Scrubbing the timeline IS calling
 * this with a different `t` — there is no separate live path.
 *
 * Contract: `events` must be sorted ascending by (ts, id) — the store keeps
 * them that way. The function never mutates its inputs.
 */

export interface SceneOpts {
  /** Absolute repo root, used to relativize absolute event paths. */
  repoRoot: string
  /** Heat decay half-life. Default 60s. */
  halfLifeMs?: number
  /** Max trail points kept per session. Default 10. */
  trailLength?: number
  /** Trail points older than this (vs t) are dropped. Default 3min. */
  trailWindowMs?: number
  /** A session with no events for this long is inactive. Default 5min. */
  sessionIdleMs?: number
  /** How many trailing events to expose for the ticker. Default 12. */
  recentCount?: number
}

export interface TrailPoint {
  path: string
  ts: number
  kind: string
}

export interface SessionScene {
  sessionId: string
  agent: string
  startTs: number
  lastEventTs: number
  eventCount: number
  /** Repo-relative path of the file the session last touched (≤ t). */
  cursorPath: string | null
  cursorTs: number
  /** Oldest → newest, consecutive duplicates collapsed; includes the cursor. */
  trail: TrailPoint[]
  /** True when lastEventTs is within sessionIdleMs of t. */
  active: boolean
}

export interface Scene {
  t: number
  /** Repo-relative path → decayed heat (0..~). */
  heat: Map<string, number>
  /** Repo-relative path → sessionId contributing the most heat (or null = unattributed). */
  hotSession: Map<string, string | null>
  /** Repo-relative path → total touches up to t (churn; never decays). */
  touched: Map<string, number>
  /** Sorted by startTs. */
  sessions: SessionScene[]
  /** The last `recentCount` events at or before t (chronological). */
  recent: AgentEvent[]
  maxHeat: number
}

/** Heat weight per event kind; kinds absent here don't touch files. */
const TOUCH_WEIGHT: Record<string, number> = {
  'file.edit': 1,
  'file.write': 1,
  'file.read': 0.35,
  'file.delete': 0.8,
  'file.rename': 0.5,
}

/**
 * Relativize an event path against the repo root. Returns null for paths
 * outside the repo (or non-strings) — those never appear on the map.
 */
export function relPath(p: unknown, repoRoot: string): string | null {
  if (typeof p !== 'string' || p.length === 0) return null
  if (!p.startsWith('/')) return p // already repo-relative
  const root = repoRoot.endsWith('/') ? repoRoot : repoRoot + '/'
  if (!p.startsWith(root)) return null
  const rel = p.slice(root.length)
  return rel.length ? rel : null
}

export function computeScene(events: readonly AgentEvent[], t: number, opts: SceneOpts): Scene {
  const halfLife = opts.halfLifeMs ?? 60_000
  const trailLength = opts.trailLength ?? 10
  const trailWindow = opts.trailWindowMs ?? 180_000
  const idleMs = opts.sessionIdleMs ?? 300_000
  const recentCount = opts.recentCount ?? 12
  // Beyond ~12 half-lives the contribution is < 0.03% — treat as cold.
  const cutoffAge = halfLife * 12

  const heat = new Map<string, number>()
  const heatBySession = new Map<string, Map<string | null, number>>()
  const touched = new Map<string, number>()
  const sessions = new Map<string, SessionScene>()

  // Sorted input → binary search for the first event after t, fold only [0, cut).
  const cut = upperBound(events, t)

  for (let i = 0; i < cut; i++) {
    const e = events[i]!
    const ts = Date.parse(e.ts)
    if (!Number.isFinite(ts)) continue

    let sess: SessionScene | undefined
    if (e.sessionId) {
      sess = sessions.get(e.sessionId)
      if (!sess) {
        sess = {
          sessionId: e.sessionId,
          agent: e.agent,
          startTs: ts,
          lastEventTs: ts,
          eventCount: 0,
          cursorPath: null,
          cursorTs: 0,
          trail: [],
          active: false,
        }
        sessions.set(e.sessionId, sess)
      }
      sess.lastEventTs = ts
      sess.eventCount++
    }

    const w = TOUCH_WEIGHT[e.kind]
    if (w === undefined) continue
    const path = relPath(e.payload.path, opts.repoRoot)
    if (!path) continue

    touched.set(path, (touched.get(path) ?? 0) + 1)

    const age = t - ts
    if (age < cutoffAge) {
      const h = w * Math.pow(2, -age / halfLife)
      heat.set(path, (heat.get(path) ?? 0) + h)
      let by = heatBySession.get(path)
      if (!by) heatBySession.set(path, (by = new Map()))
      by.set(e.sessionId, (by.get(e.sessionId) ?? 0) + h)
    }

    if (sess) {
      sess.cursorPath = path
      sess.cursorTs = ts
      const last = sess.trail[sess.trail.length - 1]
      if (last && last.path === path) {
        last.ts = ts
        last.kind = e.kind
      } else {
        sess.trail.push({ path, ts, kind: e.kind })
        // Cheap bound so a long fold doesn't grow trails without limit.
        if (sess.trail.length > trailLength * 4) sess.trail = sess.trail.slice(-trailLength * 2)
      }
    }
  }

  const hotSession = new Map<string, string | null>()
  for (const [path, by] of heatBySession) {
    let best: string | null = null
    let bestH = -1
    for (const [sid, h] of by) {
      if (h > bestH) {
        bestH = h
        best = sid
      }
    }
    hotSession.set(path, best)
  }

  let maxHeat = 0
  for (const h of heat.values()) if (h > maxHeat) maxHeat = h

  const sessionList = [...sessions.values()].sort((a, b) => a.startTs - b.startTs)
  for (const s of sessionList) {
    s.active = t - s.lastEventTs <= idleMs
    s.trail = s.trail.filter((p) => t - p.ts <= trailWindow).slice(-trailLength)
  }

  return {
    t,
    heat,
    hotSession,
    touched,
    sessions: sessionList,
    recent: events.slice(Math.max(0, cut - recentCount), cut),
    maxHeat,
  }
}

/** First index whose ts is strictly after t (events sorted ascending by ts). */
export function upperBound(events: readonly AgentEvent[], t: number): number {
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const ts = Date.parse(events[mid]!.ts)
    if (Number.isFinite(ts) && ts > t) hi = mid
    else lo = mid + 1
  }
  return lo
}
