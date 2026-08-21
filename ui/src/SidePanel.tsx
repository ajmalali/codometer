import { useEffect, useMemo, useState } from 'react'
import type { AgentEvent } from '../../src/types.js'
import type { SymbolInfo } from '../../src/index/types.js'
import { relPath } from '../../src/replay/scene.js'
import { useStore } from './store.js'
import { KIND_CSS, sessionCss } from './colors.js'

/** Flat 2D detail panel (§8: never render text in 3D). */

interface Hunk {
  oldStart: number
  newStart: number
  lines: string[]
}

export function SidePanel() {
  const selected = useStore((s) => s.selected)
  const events = useStore((s) => s.events)
  const meta = useStore((s) => s.meta)
  const scene = useStore((s) => s.scene)
  const [outline, setOutline] = useState<SymbolInfo[] | null>(null)

  useEffect(() => {
    setOutline(null)
    if (!selected) return
    let gone = false
    fetch(`/api/index/outline?path=${encodeURIComponent(selected)}`)
      .then((r) => r.json())
      .then((d) => {
        if (!gone) setOutline(d.outline?.symbols ?? null)
      })
      .catch(() => {})
    return () => {
      gone = true
    }
  }, [selected])

  const t = scene?.t ?? Date.now()
  const fileEvents = useMemo(() => {
    if (!selected || !meta) return []
    return events.filter(
      (e) => relPath(e.payload.path, meta.repoRoot) === selected && Date.parse(e.ts) <= t
    )
  }, [selected, events, meta, t])

  if (!selected) return null

  const lastDiff = [...fileEvents]
    .reverse()
    .find((e) => (e.kind === 'file.edit' || e.kind === 'file.write') && Array.isArray(e.payload.hunks) && (e.payload.hunks as Hunk[]).length > 0)

  return (
    <div className="panel">
      <div className="panel-head">
        <span className="panel-path">{selected}</span>
        <button className="panel-close" onClick={() => useStore.getState().select(null)}>
          ×
        </button>
      </div>
      <div className="panel-stats">
        {fileEvents.length} event{fileEvents.length === 1 ? '' : 's'} up to playhead
        {scene?.touched.get(selected) ? ` · ${scene.touched.get(selected)} touches` : ''}
      </div>

      {lastDiff && (
        <section>
          <h3>
            last {lastDiff.kind === 'file.write' ? 'write' : 'edit'}
            {typeof lastDiff.payload.astSummary === 'string' && (
              <span className="ast"> ⟨{lastDiff.payload.astSummary}⟩</span>
            )}
          </h3>
          <div className="diff">
            {(lastDiff.payload.hunks as Hunk[]).slice(0, 6).map((h, i) => (
              <div key={i} className="hunk">
                <div className="hunk-head">
                  @@ -{h.oldStart} +{h.newStart} @@
                </div>
                {h.lines.slice(0, 40).map((l, j) => (
                  <div key={j} className={`dl ${l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}`}>
                    {l || ' '}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      )}

      {outline && outline.length > 0 && (
        <section>
          <h3>outline</h3>
          <div className="outline">
            {outline.map((s, i) => (
              <div key={i} className="sym">
                <span className="sym-kind">{s.kind}</span>{' '}
                {s.container ? <span className="dim">{s.container}.</span> : null}
                {s.name}
                <span className="dim"> :{s.startLine}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section>
        <h3>history</h3>
        <div className="history">
          {[...fileEvents]
            .reverse()
            .slice(0, 30)
            .map((e) => (
              <HistoryRow key={e.id} e={e} />
            ))}
        </div>
      </section>
    </div>
  )
}

function HistoryRow({ e }: { e: AgentEvent }) {
  return (
    <div className="hrow">
      <span className="dim">{new Date(e.ts).toLocaleTimeString()}</span>
      <span style={{ color: KIND_CSS[e.kind] ?? '#8b949e' }}>{e.kind.replace('file.', '')}</span>
      <span style={{ color: sessionCss(e.sessionId) }}>{e.sessionId ? e.sessionId.slice(0, 8) : e.source}</span>
      {typeof e.payload.astSummary === 'string' && <span className="ast">{e.payload.astSummary}</span>}
      {e.attribution === 'unknown' && <span className="warn">unattributed</span>}
    </div>
  )
}
