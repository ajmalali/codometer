import type { AgentEvent } from '../types.js'
import { relPath } from '../replay/scene.js'
import { PRICE_TABLE_VERSION } from './prices.js'
import type { Alert, Analytics, SessionStats } from './analytics.js'

/**
 * Session report (§8): the shareable audit artifact. Plain markdown, built
 * entirely from the event log + analytics — deterministic, no egress.
 */

export interface ReportInput {
  session: SessionStats
  analytics: Analytics
  /** Events belonging to this session, sorted ascending. */
  events: readonly AgentEvent[]
  repoRoot: string
  generatedAt: string
}

interface Hunk {
  oldStart: number
  newStart: number
  lines: string[]
}

export function renderReport(input: ReportInput): string {
  const { session: s, repoRoot } = input
  const sid8 = s.sessionId.slice(0, 8)
  const alerts = input.analytics.alerts.filter(
    (a) => a.sessionId === s.sessionId || (a.sessionId === null && a.ts >= s.startTs && a.ts <= s.lastEventTs + 60_000)
  )
  const commands = input.analytics.commands.filter((c) => c.sessionId === s.sessionId)
  const files = collectFileStats(input.events, repoRoot)

  const out: string[] = []
  const push = (line = '') => out.push(line)

  push(`# Codometer session report — ${sid8}`)
  push()
  push(`| | |`)
  push(`|---|---|`)
  push(`| Agent | ${s.agent} |`)
  push(`| Session | \`${s.sessionId}\` |`)
  push(`| Repo | \`${repoRoot}\` |`)
  push(`| Start | ${iso(s.startTs)} |`)
  push(`| End | ${iso(s.lastEventTs)} (${duration(s.durationMs)}) |`)
  push(`| Events | ${s.eventCount} (${s.promptCount} prompts, ${s.reads} reads, ${s.edits} edits, ${s.commands} commands) |`)
  push(`| Generated | ${input.generatedAt} |`)
  push()

  push(`## Review summary`)
  push()
  push(`- **Blast radius: ${pct(s.blastRadius)}** of the repo (import-weighted) — ${s.changedFiles.length} files changed, ${s.readFileCount} read.`)
  const critical = alerts.filter((a) => a.severity === 'critical').length
  push(
    alerts.length === 0
      ? `- **No alerts.**`
      : `- **${alerts.length} alert${alerts.length === 1 ? '' : 's'}** (${critical} critical) — see below.`
  )
  push(
    s.testRuns === 0
      ? `- **No test runs recorded** — the session did not verify its own work with tests.`
      : `- **${s.testRuns} test run${s.testRuns === 1 ? '' : 's'}**, ${s.testFails} failed.`
  )
  push()

  push(`## Cost (estimated)`)
  push()
  push(`| Input | Output | Cache read | Cache write | Est. cost |`)
  push(`|---|---|---|---|---|`)
  push(
    `| ${fmtTokens(s.tokens.input)} | ${fmtTokens(s.tokens.output)} | ${fmtTokens(s.tokens.cacheRead)} | ${fmtTokens(s.tokens.cacheCreation)} | $${s.costUsd.toFixed(2)} |`
  )
  push()
  push(
    `Estimated from the bundled price table (v${PRICE_TABLE_VERSION}).` +
      (s.unpricedRequests > 0 ? ` ${s.unpricedRequests} request(s) had no price entry and are excluded.` : '')
  )
  push()

  push(`## Alerts (${alerts.length})`)
  push()
  if (alerts.length === 0) push(`None.`)
  for (const a of alerts) push(`- ${alertLine(a)}`)
  push()

  const found = input.analytics.patterns.find((p) => p.sessionId === s.sessionId)
  push(`## Patterns (${found?.patterns.length ?? 0})`)
  push()
  push(`Outcome: ${found?.outcome ?? 'none'} (result of the last test command).`)
  push()
  if (!found?.patterns.length) push(`None.`)
  for (const p of found?.patterns ?? [])
    push(`- ${time(p.ts)} **${p.kind}** — ${p.message} (events: ${p.eventIds.map((id) => `\`${id}\``).join(', ')})`)
  push()

  push(`## Test gaming (${found?.gaming.length ?? 0})`)
  push()
  if (!found?.gaming.length) push(`None.`)
  for (const g of found?.gaming ?? []) {
    push(`- ${time(g.ts)} **${g.kind}** — ${g.message} (events: ${g.eventIds.map((id) => `\`${id}\``).join(', ')})`)
    if (g.hunk) push(['', '  ```diff', ...g.hunk.split('\n').map((l) => `  ${l}`), '  ```'].join('\n'))
  }
  push()

  if (commands.length > 0) {
    push(`## Test & build commands`)
    push()
    for (const c of commands) {
      const mark = c.outcome === 'pass' ? '✅' : c.outcome === 'fail' ? '❌' : '❔'
      push(`- ${time(c.ts)} ${mark} \`${c.command.slice(0, 100)}\` (${c.classification})`)
    }
    push()
  }

  push(`## Files changed (${s.changedFiles.length})`)
  push()
  if (s.changedFiles.length === 0) {
    push(`None.`)
  } else {
    push(`| File | Edits | Reads | Last AST change |`)
    push(`|---|---|---|---|`)
    for (const path of s.changedFiles) {
      const f = files.get(path)
      push(`| \`${path}\` | ${f?.edits ?? 0} | ${f?.reads ?? 0} | ${f?.astSummary ?? ''} |`)
    }
  }
  push()

  const withDiffs = s.changedFiles
    .map((path) => ({ path, f: files.get(path) }))
    .filter((x) => x.f?.lastHunks?.length)
    .sort((a, b) => (b.f!.edits - a.f!.edits) || (a.path < b.path ? -1 : 1))
    .slice(0, 10)
  if (withDiffs.length > 0) {
    push(`## Appendix — last diff per file (top ${withDiffs.length} by edits)`)
    push()
    for (const { path, f } of withDiffs) {
      push(`### \`${path}\``)
      push()
      push('```diff')
      let lines = 0
      for (const h of f!.lastHunks!) {
        if (lines >= 60) break
        push(`@@ -${h.oldStart} +${h.newStart} @@`)
        for (const l of h.lines) {
          if (lines >= 60) {
            push(`… (truncated)`)
            break
          }
          push(l)
          lines++
        }
      }
      push('```')
      push()
    }
  }

  push(`---`)
  push(`Generated by codometer — local-first, deterministic, zero egress.`)
  push()
  return out.join('\n')
}

interface FileStat {
  edits: number
  reads: number
  astSummary: string | null
  lastHunks: Hunk[] | null
}

function collectFileStats(events: readonly AgentEvent[], repoRoot: string): Map<string, FileStat> {
  const files = new Map<string, FileStat>()
  for (const e of events) {
    const path = relPath(e.payload.path, repoRoot)
    if (!path) continue
    let f = files.get(path)
    if (!f) files.set(path, (f = { edits: 0, reads: 0, astSummary: null, lastHunks: null }))
    if (e.kind === 'file.read') f.reads++
    if (e.kind === 'file.edit' || e.kind === 'file.write') {
      f.edits++
      if (typeof e.payload.astSummary === 'string') f.astSummary = e.payload.astSummary
      if (Array.isArray(e.payload.hunks) && e.payload.hunks.length > 0) f.lastHunks = e.payload.hunks as Hunk[]
    }
  }
  return files
}

function alertLine(a: Alert): string {
  const badge = a.severity === 'critical' ? '🔴' : '🟡'
  return `${badge} ${time(a.ts)} **${a.kind}** — ${a.message}`
}

function iso(t: number): string {
  return new Date(t).toISOString()
}

function time(t: number): string {
  return new Date(t).toISOString().slice(11, 19)
}

function duration(ms: number): string {
  const min = Math.round(ms / 60_000)
  if (min < 1) return `${Math.round(ms / 1000)}s`
  if (min < 60) return `${min}min`
  return `${Math.floor(min / 60)}h ${min % 60}min`
}

function pct(x: number): string {
  return `${(x * 100).toFixed(x >= 0.1 ? 0 : 1)}%`
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}
