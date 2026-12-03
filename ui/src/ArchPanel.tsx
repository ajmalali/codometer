import { useState, type ReactElement } from 'react'
import { SHAPE_LABEL, SHAPE_ORDER, type Shape } from '../../src/layout/shapes.js'
import { useStore } from './store.js'

/**
 * The two flat pieces the architecture map needs around it: the shape key
 * (which silhouette means which kind of file) and the control that names the
 * modules. Until the opt-in `claude` pass runs, boundaries come from the
 * directory grouping and say so — the map is never blocked on an LLM.
 */

/** Icon outlines, in a 20×20 box. Labels come from the shared vocabulary. */
const ICON: Record<Shape, ReactElement> = {
  box: <rect x="4" y="4" width="12" height="12" />,
  cylinder: <ellipse cx="10" cy="10" rx="7" ry="7" />,
  diamond: <polygon points="10,2 18,10 10,18 2,10" />,
  hexagon: <polygon points="10,2.5 16.5,6.2 16.5,13.8 10,17.5 3.5,13.8 3.5,6.2" />,
  sheet: <rect x="2.5" y="7" width="15" height="6" />,
  cone: <polygon points="10,3 17,16 3,16" />,
  dome: <path d="M2.5 15 A7.5 7.5 0 0 1 17.5 15 Z" />,
  octagon: <polygon points="7,3 13,3 17,7 17,13 13,17 7,17 3,13 3,7" />,
  slab: <rect x="6" y="6" width="8" height="8" />,
}

export function ShapeKey() {
  const [open, setOpen] = useState(false)
  return (
    <div className={`shape-key${open ? ' open' : ''}`}>
      <button className="shape-key-toggle" onClick={() => setOpen(!open)}>
        shapes {open ? '▾' : '▸'}
      </button>
      {open && (
        <div className="shape-key-rows">
          {SHAPE_ORDER.map((s) => (
            <div key={s} className="shape-key-row">
              <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
                <g fill="none" stroke="currentColor" strokeWidth="1.6">
                  {ICON[s]}
                </g>
              </svg>
              <span>{SHAPE_LABEL[s]}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function ArchControl() {
  const arch = useStore((s) => s.arch)
  const archLayout = useStore((s) => s.archLayout)
  const layoutStatus = useStore((s) => s.layoutStatus)
  const generateArch = useStore((s) => s.generateArch)

  if (arch?.state === 'generating') {
    return (
      <span className="arch-ctl">
        <span className="building">naming modules…</span>
      </span>
    )
  }
  if (arch?.state === 'ready') {
    return (
      <span className="arch-ctl" title={arch.map.summary}>
        <span className="dim">{archLayout?.modules.length ?? arch.map.modules.length} modules</span>
        <button onClick={() => generateArch(true)} title="re-run the architecture pass">
          ↻
        </button>
      </span>
    )
  }
  return (
    <span className="arch-ctl">
      <span className="dim" title="boundaries are directories until the architecture pass runs">
        {archLayout?.modules.length ?? 0} folders
      </span>
      <button
        disabled={layoutStatus !== 'ready'}
        onClick={() => generateArch()}
        title="one-time local pass with your claude CLI — groups files into named modules"
      >
        name modules
      </button>
      {arch?.state === 'error' && <span className="arch-err" title={arch.error}>failed</span>}
    </span>
  )
}
