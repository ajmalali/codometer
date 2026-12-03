import { useEffect, useMemo, type CSSProperties } from 'react'
import { computeScene } from '../../src/replay/scene.js'
import { computeAnalytics } from '../../src/analytics/analytics.js'
import { CATEGORY_LABEL } from '../../src/layout/categories.js'
import { boot, useStore } from './store.js'
import { MapCanvas } from './Map.js'
import { ArchControl, ShapeKey } from './ArchPanel.js'
import { Timeline } from './Timeline.js'
import { SidePanel } from './SidePanel.js'
import { FileTree } from './FileTree.js'
import { Legend, Ticker } from './Ticker.js'
import { Alerts } from './Alerts.js'

/** Flip the tooltip inward near the right/bottom viewport edges. */
function tooltipStyle(x: number, y: number): CSSProperties {
  const flipX = x > window.innerWidth - 300
  const flipY = y > window.innerHeight - 60
  return {
    left: x + (flipX ? -14 : 14),
    top: y + (flipY ? -10 : 10),
    transform: `translate(${flipX ? '-100%' : '0'}, ${flipY ? '-100%' : '0'})`,
  }
}

/** The map is module-shaped now, so the overlay has two honest levels. */
const DEPS_MODES = ['off', 'auto', 'files'] as const
const DEPS_LABEL = { off: 'off', auto: 'modules', files: 'files' } as const

export function App() {
  const meta = useStore((s) => s.meta)
  const layoutStatus = useStore((s) => s.layoutStatus)
  const wsState = useStore((s) => s.wsState)
  const events = useStore((s) => s.events)
  const hover = useStore((s) => s.hover)
  const live = useStore((s) => s.live)
  const layout = useStore((s) => s.layout)
  const depsMode = useStore((s) => s.depsMode)
  const setDepsMode = useStore((s) => s.setDepsMode)
  const categoryByPath = useMemo(
    () => new Map(layout.map((n) => [n.path, n.category])),
    [layout]
  )

  useEffect(() => {
    void boot()
  }, [])

  // The scene clock: recompute the replay scene ~6×/s. Live mode advances t
  // with the wall clock; scrub mode holds it (setScrub also recomputes
  // synchronously so dragging is immediate).
  useEffect(() => {
    let raf = 0
    let last = 0
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      if (now - last < 150) return
      last = now
      const st = useStore.getState()
      if (!st.meta) return
      const t = st.live ? Date.now() : st.scrubT
      st.setScene(computeScene(st.events, t, { repoRoot: st.meta.repoRoot }))
      st.setAnalytics(
        computeAnalytics(st.events, t, {
          repoRoot: st.meta.repoRoot,
          centrality: st.centrality,
          fileCount: st.fileCount,
        })
      )
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <div className="app">
      <MapCanvas />
      <header className="hud hud-header">
        <h1>codometer</h1>
        {meta && <span className="dim">{meta.repoRoot}</span>}
        <span className="dim">{events.length} events</span>
        {layoutStatus !== 'ready' && <span className="building">indexing…</span>}
        <ArchControl />
        <ShapeKey />
        <span className="deps-ctl">
          <span className="dim">deps</span>
          {DEPS_MODES.map((m) => (
            <button key={m} className={depsMode === m ? 'on' : ''} onClick={() => setDepsMode(m)}>
              {DEPS_LABEL[m]}
            </button>
          ))}
        </span>
        <span className={`ws ${wsState}`}>
          ● {wsState === 'live' ? (live ? 'live' : 'scrubbing') : wsState}
        </span>
      </header>
      <Legend />
      <Alerts />
      <Ticker />
      <FileTree />
      <SidePanel />
      <Timeline />
      {hover && (
        <div className="tooltip" style={tooltipStyle(hover.x, hover.y)}>
          {hover.path}
          {categoryByPath.has(hover.path) && (
            <span className="dim"> · {CATEGORY_LABEL[categoryByPath.get(hover.path)!]}</span>
          )}
        </div>
      )}
    </div>
  )
}
