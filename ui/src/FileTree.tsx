import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react'
import type { LayoutNode } from '../../src/layout/treemap.js'
import { CATEGORY_CSS, CATEGORY_LABEL, CATEGORY_ORDER, type Category } from '../../src/layout/categories.js'
import { useStore } from './store.js'

/**
 * VSCode-style explorer over the layout tree. Clicking a row selects it and
 * flies the map camera to its rectangle. The header toggle reveals hidden
 * (dot) and git-ignored files on both the tree and the map; the footer is the
 * folder-category color legend.
 */

const MIN_W = 180
const MAX_W = 480

export function FileTree() {
  const layout = useStore((s) => s.layout)
  const selected = useStore((s) => s.selected)
  const showHidden = useStore((s) => s.showHidden)
  const [open, setOpen] = useState(true)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [width, setWidth] = useState(() => {
    const saved = parseInt(localStorage.getItem('codometer.treeW') ?? '', 10)
    return Number.isFinite(saved) ? Math.min(MAX_W, Math.max(MIN_W, saved)) : 236
  })
  const listRef = useRef<HTMLDivElement>(null)

  const children = useMemo(() => {
    const m = new Map<string, LayoutNode[]>()
    for (const n of layout) {
      if (n.path === '') continue
      const i = n.path.lastIndexOf('/')
      const parent = i === -1 ? '' : n.path.slice(0, i)
      let arr = m.get(parent)
      if (!arr) {
        arr = []
        m.set(parent, arr)
      }
      arr.push(n)
    }
    for (const arr of m.values())
      arr.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name < b.name ? -1 : 1))
    return m
  }, [layout])

  const fileCount = useMemo(() => layout.filter((n) => !n.isDir).length, [layout])

  const categoriesPresent = useMemo(() => {
    const present = new Set<Category>()
    for (const n of layout) if (!n.isDir) present.add(n.category)
    return CATEGORY_ORDER.filter((c) => present.has(c))
  }, [layout])

  // Reveal a selection made on the map: expand its ancestors…
  useEffect(() => {
    if (!selected) return
    setExpanded((prev) => {
      const next = new Set(prev)
      const parts = selected.split('/')
      let p = ''
      for (let i = 0; i < parts.length - 1; i++) {
        p = p ? `${p}/${parts[i]}` : parts[i]!
        next.add(p)
      }
      return next
    })
  }, [selected])
  // …then scroll the row into view once it exists.
  useEffect(() => {
    if (!selected) return
    const el = listRef.current?.querySelector(`[data-path="${CSS.escape(selected)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selected, expanded])

  if (!open) {
    return (
      <button className="tree-reopen" onClick={() => setOpen(true)} title="show file tree">
        ▸ files
      </button>
    )
  }

  const st = useStore.getState()

  const toggle = (path: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  // Drag the right edge to resize; pointer capture keeps events on the handle.
  const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    handle.classList.add('dragging')
    const startX = e.clientX
    const startW = width
    const move = (ev: PointerEvent) =>
      setWidth(Math.min(MAX_W, Math.max(MIN_W, startW + ev.clientX - startX)))
    const up = () => {
      handle.classList.remove('dragging')
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      setWidth((w) => {
        localStorage.setItem('codometer.treeW', String(w))
        return w
      })
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
  }

  const rows: ReactElement[] = []
  const emit = (parent: string, depth: number) => {
    for (const n of children.get(parent) ?? []) {
      const isExpanded = n.isDir && expanded.has(n.path)
      rows.push(
        <div
          key={n.path}
          data-path={n.path}
          className={`tree-row ${selected === n.path ? 'sel' : ''} ${n.hidden || n.ignored ? 'muted' : ''}`}
          style={{ paddingLeft: 6 + depth * 12 }}
          title={n.path}
          onClick={() => {
            if (n.isDir) toggle(n.path)
            else st.select(n.path)
            st.requestFly(n.path)
          }}
        >
          <span
            className="tree-chevron"
            onClick={
              n.isDir
                ? (e) => {
                    // Quiet path: toggle without moving the camera.
                    e.stopPropagation()
                    toggle(n.path)
                  }
                : undefined
            }
          >
            {n.isDir ? (isExpanded ? '▾' : '▸') : ''}
          </span>
          <span className="tree-dot" style={{ background: CATEGORY_CSS[n.category] }} />
          <span className="tree-name">{n.name}</span>
        </div>
      )
      if (isExpanded) emit(n.path, depth + 1)
    }
  }
  emit('', 0)

  return (
    <div className="tree" style={{ width }}>
      <div className="tree-head">
        <span className="tree-title">files</span>
        <span className="dim">{fileCount}</span>
        <label className="tree-toggle" title="show hidden (dot) and git-ignored files">
          <input type="checkbox" checked={showHidden} onChange={() => st.toggleHidden()} />
          hidden
        </label>
        <button className="tree-close" onClick={() => setOpen(false)} title="collapse file tree">
          ◂
        </button>
      </div>
      <div className="tree-list" ref={listRef}>
        {rows.length ? rows : <div className="dim tree-empty">indexing…</div>}
      </div>
      <div className="tree-legend">
        {categoriesPresent.map((c) => (
          <span key={c} className="tree-cat">
            <span className="tree-dot" style={{ background: CATEGORY_CSS[c] }} />
            {CATEGORY_LABEL[c]}
          </span>
        ))}
      </div>
      <div className="tree-resize" onPointerDown={onResizeDown} />
    </div>
  )
}
