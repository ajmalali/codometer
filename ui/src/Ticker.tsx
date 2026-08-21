import { useStore } from './store.js'
import { relPath } from '../../src/replay/scene.js'
import { KIND_CSS, sessionCss } from './colors.js'
import type { AgentEvent } from '../../src/types.js'

/** Small recent-events readout at the playhead — the feed, shrunk to a ticker. */

const HIDDEN = new Set(['api.usage', 'command.result'])

export function Ticker() {
  const scene = useStore((s) => s.scene)
  const meta = useStore((s) => s.meta)
  if (!scene || !meta) return null
  const rows = scene.recent.filter((e) => !HIDDEN.has(e.kind)).slice(-7)
  return (
    <div className="ticker">
      {rows.map((e) => (
        <div key={e.id} className="trow">
          <span className="dim">{new Date(e.ts).toLocaleTimeString()}</span>
          <span style={{ color: KIND_CSS[e.kind] ?? '#8b949e' }}>{e.kind}</span>
          <span className="trow-detail">{detail(e, meta.repoRoot)}</span>
        </div>
      ))}
    </div>
  )
}

function detail(e: AgentEvent, root: string): string {
  const p = e.payload
  const path = relPath(p.path, root)
  switch (e.kind) {
    case 'session.start':
      return `session ${e.sessionId?.slice(0, 8) ?? ''} started`
    case 'prompt':
      return `prompt (${p.length} chars)`
    case 'command.run':
      return `$ ${String(p.command ?? '').slice(0, 60)}`
    case 'commit':
      return String(p.subject ?? '').slice(0, 60)
    case 'branch.switch':
      return `→ ${p.branch}`
    case 'subagent.start':
      return `subagent: ${String(p.description ?? '').slice(0, 50)}`
    default:
      return path ?? String(p.path ?? '')
  }
}

export function Legend() {
  const scene = useStore((s) => s.scene)
  const analytics = useStore((s) => s.analytics)
  if (!scene || scene.sessions.length === 0) return null
  return (
    <div className="legend">
      {scene.sessions.slice(-8).map((s) => {
        const stats = analytics?.sessions.find((a) => a.sessionId === s.sessionId)
        return (
          <div key={s.sessionId} className={`lrow ${s.active ? 'active' : ''}`}>
            <span className="dot" style={{ background: sessionCss(s.sessionId) }} />
            <span>{s.agent}</span>
            <span className="dim">{s.sessionId.slice(0, 8)}</span>
            <span className="dim">{s.eventCount} ev</span>
            {stats && stats.costUsd > 0 && (
              <span className="dim" title="estimated cost (bundled price table)">
                ~${stats.costUsd.toFixed(2)}
              </span>
            )}
            {stats && stats.blastRadius > 0 && (
              <span className="dim" title="blast radius — share of the repo changed, import-weighted">
                ⌀{(stats.blastRadius * 100).toFixed(1)}%
              </span>
            )}
            <a
              className="report-link"
              href={`/api/report?session=${encodeURIComponent(s.sessionId)}`}
              title="download session report (markdown)"
            >
              ⇓
            </a>
          </div>
        )
      })}
    </div>
  )
}
