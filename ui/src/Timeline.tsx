import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from './store.js'
import { sessionCss } from './colors.js'

/**
 * Timeline (§8): activity histogram + session/commit markers + draggable
 * playhead. Scrubbing IS replay — it just moves `t`; LIVE pins `t` to now.
 */

const TOUCH_KINDS = new Set(['file.read', 'file.edit', 'file.write', 'file.delete', 'file.rename'])

export function Timeline() {
  const events = useStore((s) => s.events)
  const analytics = useStore((s) => s.analytics)
  const live = useStore((s) => s.live)
  const scrubT = useStore((s) => s.scrubT)
  const domain = useStore((s) => s.domain)
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  // Re-render on a slow clock while live so the window slides with now.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!live) return
    const iv = setInterval(() => setTick((n) => n + 1), 500)
    return () => clearInterval(iv)
  }, [live])

  const now = Date.now()
  const [d0, d1] = useMemo((): [number, number] => {
    if (domain) return domain
    const first = events.length ? Date.parse(events[0]!.ts) : now - 3600_000
    return [Math.min(first, now - 60_000), now]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [domain, events, live ? now : scrubT])

  const frac = (t: number) => (t - d0) / Math.max(1, d1 - d0)
  const playT = live ? now : scrubT

  const markers = useMemo(
    () =>
      events
        .filter((e) => e.kind === 'session.start' || e.kind === 'commit')
        .map((e) => ({ kind: e.kind, t: Date.parse(e.ts), sessionId: e.sessionId })),
    [events]
  )

  // Histogram of file touches, buckets colored by their dominant session.
  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap) return
    const w = wrap.clientWidth
    const h = 36
    const dpr = window.devicePixelRatio || 1
    canvas.width = w * dpr
    canvas.height = h * dpr
    const ctx = canvas.getContext('2d')!
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, w, h)
    const BINS = Math.max(40, Math.floor(w / 5))
    const counts = new Array<number>(BINS).fill(0)
    const bySession = new Map<number, Map<string | null, number>>()
    for (const e of events) {
      if (!TOUCH_KINDS.has(e.kind)) continue
      const t = Date.parse(e.ts)
      const f = frac(t)
      if (f < 0 || f > 1) continue
      const b = Math.min(BINS - 1, Math.floor(f * BINS))
      counts[b] = counts[b]! + 1
      let m = bySession.get(b)
      if (!m) bySession.set(b, (m = new Map()))
      m.set(e.sessionId, (m.get(e.sessionId) ?? 0) + 1)
    }
    const max = Math.max(1, ...counts)
    const bw = w / BINS
    for (let b = 0; b < BINS; b++) {
      if (!counts[b]) continue
      let best: string | null = null
      let bestN = -1
      for (const [sid, n] of bySession.get(b) ?? []) {
        if (n > bestN) {
          bestN = n
          best = sid
        }
      }
      const bh = Math.max(2, (Math.log(1 + counts[b]!) / Math.log(1 + max)) * (h - 2))
      ctx.fillStyle = sessionCss(best)
      ctx.globalAlpha = 0.8
      ctx.fillRect(b * bw + 0.5, h - bh, Math.max(1, bw - 1), bh)
    }
  })

  const tFromClient = (clientX: number): number => {
    const rect = wrapRef.current!.getBoundingClientRect()
    const f = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    return d0 + f * (d1 - d0)
  }

  const onPointerDown = (e: React.PointerEvent) => {
    ;(e.target as Element).setPointerCapture(e.pointerId)
    useStore.getState().setScrub(tFromClient(e.clientX))
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (e.buttons & 1) useStore.getState().setScrub(tFromClient(e.clientX))
  }
  const onWheel = (e: React.WheelEvent) => {
    const t = tFromClient(e.clientX)
    const factor = Math.exp(e.deltaY * 0.0015)
    const n0 = t - (t - d0) * factor
    const n1 = t + (d1 - t) * factor
    if (n1 - n0 < 5_000) return
    useStore.getState().setDomain(n1 - n0 >= (live ? now : d1) - Math.min(n0, d0) ? null : [n0, n1])
  }

  const fmt = (t: number) => new Date(t).toLocaleTimeString()

  return (
    <div className="timeline">
      <div
        className="tl-track"
        ref={wrapRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onWheel={onWheel}
        onDoubleClick={() => useStore.getState().setDomain(null)}
      >
        <div className="tl-markers">
          {markers.map((m, i) => {
            const f = frac(m.t)
            if (f < 0 || f > 1) return null
            return m.kind === 'session.start' ? (
              <div
                key={i}
                className="tl-session"
                style={{ left: `${f * 100}%`, background: sessionCss(m.sessionId) }}
                title={`session ${m.sessionId?.slice(0, 8) ?? ''} — ${fmt(m.t)}`}
              />
            ) : (
              <div key={i} className="tl-commit" style={{ left: `${f * 100}%` }} title={`commit — ${fmt(m.t)}`} />
            )
          })}
          {analytics?.commands.map((cmd, i) => {
            const f = frac(cmd.ts)
            if (f < 0 || f > 1) return null
            return (
              <div
                key={`c${i}`}
                className={`tl-cmd ${cmd.outcome}`}
                style={{ left: `${f * 100}%` }}
                title={`${cmd.classification} ${cmd.outcome} — ${cmd.command.slice(0, 80)} — ${fmt(cmd.ts)}`}
              >
                {cmd.outcome === 'fail' ? '✗' : cmd.outcome === 'pass' ? '✓' : '·'}
              </div>
            )
          })}
          {analytics?.alerts.map((a) => {
            const f = frac(a.ts)
            if (f < 0 || f > 1) return null
            return (
              <div
                key={a.id}
                className={`tl-alert sev-${a.severity}`}
                style={{ left: `${f * 100}%` }}
                title={`${a.kind} — ${a.message} — ${fmt(a.ts)}`}
              />
            )
          })}
        </div>
        <canvas ref={canvasRef} className="tl-canvas" />
        <div className="tl-playhead" style={{ left: `${Math.min(100, Math.max(0, frac(playT) * 100))}%` }} />
      </div>
      <div className="tl-footer">
        <span>{fmt(d0)}</span>
        <span className="tl-cursor">{live ? 'now' : fmt(playT)}</span>
        <span>
          {domain ? <button className="tl-btn" onClick={() => useStore.getState().setDomain(null)}>fit</button> : null}
          <button className={`tl-btn ${live ? 'on' : ''}`} onClick={() => useStore.getState().goLive()}>
            ● LIVE
          </button>
        </span>
      </div>
    </div>
  )
}
