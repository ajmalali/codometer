import type { AgentEvent } from '../types.js'
import type { ImportEdge } from '../index/types.js'
import { relPath, upperBound } from '../replay/scene.js'
import { estimateCost } from './prices.js'
import { classifyCommand, type CommandClass } from './classify.js'
import { computePatterns, type PatternKind, type SessionPatterns } from './patterns.js'
import type { GamingKind } from './gaming.js'

export { classifyCommand, type CommandClass }

/**
 * Analytics fold (§9): every metric here is tied to a review decision, and
 * like the scene it is a pure function of (events, t) — scrubbing the
 * timeline replays the alerts exactly as they fired. JSON-serializable
 * output (no Maps), so the server can hand it straight to /api/analytics.
 */

export interface AnalyticsOpts {
  /** Absolute repo root, used to relativize absolute event paths. */
  repoRoot: string
  /** Normalized per-file review weight (sums to 1) from import centrality. */
  centrality?: ReadonlyMap<string, number> | null
  /** Indexed file count — blast-radius denominator when centrality is absent. */
  fileCount?: number
  /** Edits to one file within thrashWindowMs that count as thrash. Default 4. */
  thrashCount?: number
  /** Default 10 min. */
  thrashWindowMs?: number
  /** Blast radius fraction that warns; 2× is critical. Default 0.1. */
  blastWarn?: number
  /** A session with no events for this long is inactive. Default 5min. */
  sessionIdleMs?: number
  /** Unattributed FS changes this close together merge into one alert. Default 60s. */
  unattributedMergeMs?: number
  /** Reads of one file with no edit between that count as a reread. Default 5. */
  rereadCount?: number
}

export type AlertKind = PatternKind | GamingKind | 'edited-unread' | 'unattributed' | 'blast-radius'

export interface Alert {
  /** Deterministic — stable across recomputes, usable as a React key. */
  id: string
  kind: AlertKind
  severity: 'warn' | 'critical'
  /** When the alert first fired. */
  ts: number
  sessionId: string | null
  path: string | null
  message: string
  /** Occurrences folded into this alert (thrash edits, unattributed files). */
  count: number
  /** The events behind a pattern alert (thrash, repeat-failed-edit, …), in log order. */
  eventIds?: string[]
}

export interface CommandOutcome {
  ts: number
  sessionId: string | null
  command: string
  classification: CommandClass
  /** From the transcript tool_result's is_error; 'unknown' for old events. */
  outcome: 'pass' | 'fail' | 'unknown'
}

export interface SessionStats {
  sessionId: string
  agent: string
  startTs: number
  lastEventTs: number
  durationMs: number
  active: boolean
  eventCount: number
  promptCount: number
  /** kind → count. */
  toolMix: Record<string, number>
  reads: number
  edits: number
  commands: number
  /** Distinct repo-relative files changed (edit/write/delete/rename). */
  changedFiles: string[]
  /** Distinct files read. */
  readFileCount: number
  /** 0..1 — Σ centrality weight of changed files (or count/fileCount fallback). */
  blastRadius: number
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number }
  /** Estimated from the bundled price table; requests it can't price are counted. */
  costUsd: number
  unpricedRequests: number
  testRuns: number
  testFails: number
}

export interface Analytics {
  t: number
  sessions: SessionStats[]
  /** Sorted ascending by ts. */
  alerts: Alert[]
  /** test/typecheck/lint/build runs, for timeline outcome markers. */
  commands: CommandOutcome[]
  /** Per session: outcome, agent, model and the named patterns found (thrash included). */
  patterns: SessionPatterns[]
  totalCostUsd: number
}

const CHANGE_KINDS = new Set(['file.edit', 'file.write', 'file.delete', 'file.rename'])

/**
 * Review weight per file from the import graph: a file other files depend on
 * deserves proportionally more scrutiny when an agent changes it. Weight is
 * (1 + in-degree) normalized over all indexed files, so Σ = 1 and blast
 * radius stays a "share of the repo, weighted" number.
 */
export function centralityFromImports(edges: readonly ImportEdge[], files: readonly string[]): Map<string, number> {
  const inDeg = new Map<string, number>()
  for (const e of edges) if (e.to !== null) inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1)
  let total = 0
  for (const f of files) total += 1 + (inDeg.get(f) ?? 0)
  const out = new Map<string, number>()
  if (total === 0) return out
  for (const f of files) out.set(f, (1 + (inDeg.get(f) ?? 0)) / total)
  return out
}

interface SessionFold {
  stats: SessionStats
  readPaths: Set<string>
  createdPaths: Set<string>
  changed: Set<string>
  /** path → edits (timestamp and event id), for thrash windows. */
  editTs: Map<string, { ts: number; id: string }[]>
  /** command.run events awaiting a result, FIFO within the session. */
  pendingCommands: { toolUseId: string | null; outcome: CommandOutcome }[]
}

export function computeAnalytics(events: readonly AgentEvent[], t: number, opts: AnalyticsOpts): Analytics {
  const thrashCount = opts.thrashCount ?? 4
  const thrashWindow = opts.thrashWindowMs ?? 600_000
  const blastWarn = opts.blastWarn ?? 0.1
  const idleMs = opts.sessionIdleMs ?? 300_000
  const mergeMs = opts.unattributedMergeMs ?? 60_000

  const sessions = new Map<string, SessionFold>()
  const alerts = new Map<string, Alert>()
  const commands: CommandOutcome[] = []
  let unattributedBurst: { alert: Alert; lastTs: number; paths: string[] } | null = null

  const cut = upperBound(events, t)
  for (let i = 0; i < cut; i++) {
    const e = events[i]!
    const ts = Date.parse(e.ts)
    if (!Number.isFinite(ts)) continue
    const path = relPath(e.payload.path, opts.repoRoot)

    let fold: SessionFold | undefined
    if (e.sessionId) {
      fold = sessions.get(e.sessionId)
      if (!fold) {
        fold = {
          stats: {
            sessionId: e.sessionId,
            agent: e.agent,
            startTs: ts,
            lastEventTs: ts,
            durationMs: 0,
            active: false,
            eventCount: 0,
            promptCount: 0,
            toolMix: {},
            reads: 0,
            edits: 0,
            commands: 0,
            changedFiles: [],
            readFileCount: 0,
            blastRadius: 0,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            costUsd: 0,
            unpricedRequests: 0,
            testRuns: 0,
            testFails: 0,
          },
          readPaths: new Set(),
          createdPaths: new Set(),
          changed: new Set(),
          editTs: new Map(),
          pendingCommands: [],
        }
        sessions.set(e.sessionId, fold)
      }
      fold.stats.lastEventTs = ts
      fold.stats.eventCount++
      fold.stats.toolMix[e.kind] = (fold.stats.toolMix[e.kind] ?? 0) + 1
    }

    // Unattributed change (§9): something touched the repo that no adapter
    // reported. Only alarming while an agent session is live — merge save
    // bursts into one alert.
    if (e.attribution !== 'agent' && e.kind.startsWith('file.') && path) {
      let anyActive = false
      for (const f of sessions.values()) {
        if (ts >= f.stats.startTs && ts - f.stats.lastEventTs <= idleMs) {
          anyActive = true
          break
        }
      }
      if (anyActive) {
        if (unattributedBurst && ts - unattributedBurst.lastTs <= mergeMs) {
          unattributedBurst.lastTs = ts
          if (!unattributedBurst.paths.includes(path)) unattributedBurst.paths.push(path)
          unattributedBurst.alert.count = unattributedBurst.paths.length
          unattributedBurst.alert.message = unattributedMessage(unattributedBurst.paths)
        } else {
          const alert: Alert = {
            id: `ua:${e.id}`,
            kind: 'unattributed',
            severity: 'warn',
            ts,
            sessionId: null,
            path,
            message: unattributedMessage([path]),
            count: 1,
          }
          alerts.set(alert.id, alert)
          unattributedBurst = { alert, lastTs: ts, paths: [path] }
        }
      }
      continue
    }

    if (!fold) continue
    const sid = fold.stats.sessionId

    switch (e.kind) {
      case 'prompt':
        fold.stats.promptCount++
        break

      case 'file.read':
        fold.stats.reads++
        if (path) {
          fold.readPaths.add(path)
          fold.stats.readFileCount = fold.readPaths.size
        }
        break

      case 'file.write':
        if (path) {
          fold.createdPaths.add(path)
          fold.changed.add(path)
          trackThrash(fold, alerts, sid, path, e.id, ts, thrashCount, thrashWindow)
        }
        break

      case 'file.edit': {
        fold.stats.edits++
        if (!path) break
        fold.changed.add(path)
        // Edited-but-never-read (§9): it changed code it never looked at.
        if (!fold.readPaths.has(path) && !fold.createdPaths.has(path)) {
          const id = `eu:${sid}:${path}`
          const existing = alerts.get(id)
          if (existing) {
            existing.count++
            existing.message = editedUnreadMessage(path, existing.count)
          } else {
            alerts.set(id, {
              id,
              kind: 'edited-unread',
              severity: 'warn',
              ts,
              sessionId: sid,
              path,
              message: editedUnreadMessage(path, 1),
              count: 1,
            })
          }
        }
        trackThrash(fold, alerts, sid, path, e.id, ts, thrashCount, thrashWindow)
        break
      }

      case 'file.delete':
      case 'file.rename':
        if (path) fold.changed.add(path)
        break

      case 'command.run': {
        fold.stats.commands++
        const command = typeof e.payload.command === 'string' ? e.payload.command : ''
        fold.pendingCommands.push({
          toolUseId: typeof e.payload.toolUseId === 'string' ? e.payload.toolUseId : null,
          outcome: { ts, sessionId: sid, command, classification: classifyCommand(command), outcome: 'unknown' },
        })
        break
      }

      case 'command.result': {
        const toolUseId = typeof e.payload.toolUseId === 'string' ? e.payload.toolUseId : null
        const idx = toolUseId !== null ? fold.pendingCommands.findIndex((p) => p.toolUseId === toolUseId) : 0
        const pending = idx >= 0 ? fold.pendingCommands.splice(idx, 1)[0] : undefined
        if (!pending) break
        if (e.payload.interrupted === true || e.payload.ok === false) pending.outcome.outcome = 'fail'
        else if (e.payload.ok === true) pending.outcome.outcome = 'pass'
        finishCommand(fold, commands, pending.outcome)
        break
      }

      case 'api.usage': {
        const tk = fold.stats.tokens
        tk.input += num(e.payload.inputTokens)
        tk.output += num(e.payload.outputTokens)
        tk.cacheRead += num(e.payload.cacheReadTokens)
        tk.cacheCreation += num(e.payload.cacheCreationTokens)
        // Adapters that get a cost from the agent itself (opencode) report it
        // on the event; otherwise price from the bundled table.
        const reported = e.payload.costUsd
        const cost =
          typeof reported === 'number' && Number.isFinite(reported)
            ? reported
            : estimateCost(e.payload.model, {
                inputTokens: num(e.payload.inputTokens),
                outputTokens: num(e.payload.outputTokens),
                cacheReadTokens: num(e.payload.cacheReadTokens),
                cacheCreationTokens: num(e.payload.cacheCreationTokens),
              })
        if (cost === null) fold.stats.unpricedRequests++
        else fold.stats.costUsd += cost
        break
      }
    }
  }

  // Commands still awaiting a result at t stay visible as 'unknown'.
  for (const fold of sessions.values())
    for (const pending of fold.pendingCommands) finishCommand(fold, commands, pending.outcome)

  // Blast radius (§9): share of the repo changed, import-weighted — "how
  // carefully do I need to review this session?"
  let totalCost = 0
  const sessionList = [...sessions.values()].map((f) => f.stats).sort((a, b) => a.startTs - b.startTs)
  for (const fold of sessions.values()) {
    const s = fold.stats
    s.changedFiles = [...fold.changed].sort()
    s.durationMs = s.lastEventTs - s.startTs
    s.active = t - s.lastEventTs <= idleMs
    s.blastRadius = blastRadius(fold.changed, opts)
    totalCost += s.costUsd
    if (s.blastRadius >= blastWarn && s.changedFiles.length > 0) {
      const id = `br:${s.sessionId}`
      alerts.set(id, {
        id,
        kind: 'blast-radius',
        severity: s.blastRadius >= blastWarn * 2 ? 'critical' : 'warn',
        ts: s.lastEventTs,
        sessionId: s.sessionId,
        path: null,
        message: `session ${s.sessionId.slice(0, 8)} changed ${s.changedFiles.length} files — ${pct(s.blastRadius)} of the repo (import-weighted)`,
        count: s.changedFiles.length,
      })
    }
  }

  // Named patterns: the session-level ones come from the pure fold in
  // patterns.ts; thrash is already tracked above and joins them as one more.
  const patterns = computePatterns(events.slice(0, cut), { repoRoot: opts.repoRoot, rereadCount: opts.rereadCount })
  for (const alert of [...alerts.values()]) {
    if (alert.kind !== 'thrash') continue
    patterns
      .find((p) => p.sessionId === alert.sessionId)
      ?.patterns.push({ kind: 'thrash', ts: alert.ts, path: alert.path, eventIds: alert.eventIds ?? [], message: alert.message })
  }
  for (const sp of patterns)
    for (const hit of sp.patterns) {
      if (hit.kind === 'thrash') continue
      const id = `pt:${hit.kind}:${sp.sessionId}:${hit.eventIds[0]}`
      alerts.set(id, {
        id,
        kind: hit.kind,
        severity: 'warn',
        ts: hit.ts,
        sessionId: sp.sessionId,
        path: hit.path,
        message: hit.message,
        count: hit.eventIds.length,
        eventIds: hit.eventIds,
      })
    }

  for (const sp of patterns)
    for (const flag of sp.gaming) {
      const id = `tg:${flag.kind}:${sp.sessionId}:${flag.eventIds[0]}:${flag.line ?? 0}`
      alerts.set(id, {
        id,
        kind: flag.kind,
        severity: 'warn',
        ts: flag.ts,
        sessionId: sp.sessionId,
        path: flag.path,
        message: flag.message,
        count: flag.eventIds.length,
        eventIds: flag.eventIds,
      })
    }

  commands.sort((a, b) => a.ts - b.ts)
  return {
    t,
    sessions: sessionList,
    alerts: [...alerts.values()].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1)),
    commands,
    patterns,
    totalCostUsd: totalCost,
  }
}

function trackThrash(
  fold: SessionFold,
  alerts: Map<string, Alert>,
  sid: string,
  path: string,
  eventId: string,
  ts: number,
  thrashCount: number,
  windowMs: number
): void {
  let list = fold.editTs.get(path)
  if (!list) fold.editTs.set(path, (list = []))
  list.push({ ts, id: eventId })
  let inWindow = 0
  for (let i = list.length - 1; i >= 0 && ts - list[i]!.ts <= windowMs; i--) inWindow++
  if (inWindow < thrashCount) return
  const eventIds = list.slice(-inWindow).map((x) => x.id)
  const id = `th:${sid}:${path}`
  const existing = alerts.get(id)
  if (existing) {
    existing.count = Math.max(existing.count, inWindow)
    existing.eventIds = eventIds
    existing.message = thrashMessage(path, existing.count, windowMs)
  } else {
    alerts.set(id, {
      id,
      kind: 'thrash',
      severity: 'critical',
      ts,
      sessionId: sid,
      path,
      message: thrashMessage(path, inWindow, windowMs),
      count: inWindow,
      eventIds,
    })
  }
}

function finishCommand(fold: SessionFold, commands: CommandOutcome[], outcome: CommandOutcome): void {
  if (outcome.classification === 'test') {
    fold.stats.testRuns++
    if (outcome.outcome === 'fail') fold.stats.testFails++
  }
  if (outcome.classification !== 'other' && outcome.classification !== 'git' && outcome.classification !== 'install')
    commands.push(outcome)
}

function blastRadius(changed: ReadonlySet<string>, opts: AnalyticsOpts): number {
  if (changed.size === 0) return 0
  const { centrality, fileCount } = opts
  if (centrality && centrality.size > 0) {
    const fallback = 1 / centrality.size
    let sum = 0
    for (const path of changed) sum += centrality.get(path) ?? fallback
    return Math.min(1, sum)
  }
  if (fileCount && fileCount > 0) return Math.min(1, changed.size / fileCount)
  return 0
}

function unattributedMessage(paths: string[]): string {
  const head = paths.slice(0, 3).join(', ')
  const rest = paths.length > 3 ? ` +${paths.length - 3} more` : ''
  return `${paths.length} file${paths.length === 1 ? '' : 's'} changed outside any agent: ${head}${rest}`
}

function editedUnreadMessage(path: string, count: number): string {
  return `${path} edited${count > 1 ? ` ${count}×` : ''} without ever being read — review it first`
}

function thrashMessage(path: string, count: number, windowMs: number): string {
  return `${path} edited ${count}× in ${Math.round(windowMs / 60_000)}min — the agent may be stuck in a loop`
}

function pct(x: number): string {
  return `${(x * 100).toFixed(x >= 0.1 ? 0 : 1)}%`
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}
