import type { ImportEdge } from '../index/types.js'
import type { LayoutNode } from '../layout/treemap.js'

/**
 * Zoom-driven dependency aggregation (§8, deps overlay). Pure functions shared
 * by the UI (arc layer, label LOD) and tests. The camera never appears here —
 * callers pass projected sizes in, so everything is deterministic and
 * testable with plain numbers.
 */

/** Dependency-overlay detail level. 'auto' follows zoom; numbers pin a depth. */
export type DepsMode = 'off' | 'auto' | 1 | 2 | 'files'

/** An aggregated dependency edge between two frontier nodes. */
export interface DepEdge {
  /** Source frontier node path. */
  a: string
  /** Target frontier node path. */
  b: string
  /** Count of underlying file→file import edges rolled into this one. */
  weight: number
  /** `${a}→${b}` — stable key for React/geometry reuse. */
  id: string
}

/** Approximate on-screen width in px of `worldW` world units at distance `dist`. */
export function projectedPx(worldW: number, dist: number, fovRad: number, viewportH: number): number {
  return worldW * (viewportH / (2 * dist * Math.tan(fovRad / 2)))
}

/**
 * Which directories are "open" (rendered as containers, recursed into) at the
 * current zoom, by projected width. Hysteresis: a dir already open stays open
 * down to `closePx`, a closed one needs `openPx` to open — so orbiting at a
 * fixed distance never flickers. The previous open set is an explicit
 * argument, keeping this a pure function.
 */
export function computeOpenSet(
  layout: LayoutNode[],
  pxW: (n: LayoutNode) => number,
  prevOpen: ReadonlySet<string>,
  openPx = 160,
  closePx = 120
): Set<string> {
  const open = new Set<string>([''])
  // Layout is sorted by path, so parents precede children — one shallow→deep pass.
  for (const n of layout) {
    if (!n.isDir || n.path === '') continue
    const i = n.path.lastIndexOf('/')
    const parent = i === -1 ? '' : n.path.slice(0, i)
    if (!open.has(parent)) continue // children of closed dirs stay closed
    const threshold = prevOpen.has(n.path) ? closePx : openPx
    if (pxW(n) >= threshold) open.add(n.path)
  }
  return open
}

/**
 * Map every node to its aggregation endpoint: the shallowest closed ancestor,
 * or itself when its whole ancestor chain is open. Accepts directory paths
 * too — Go imports resolve to package directories.
 */
export function frontierOf(openSet: ReadonlySet<string>, layout: LayoutNode[]): Map<string, string> {
  const frontier = new Map<string, string>()
  for (const n of layout) {
    if (n.path === '') continue
    const i = n.path.lastIndexOf('/')
    const parent = i === -1 ? '' : n.path.slice(0, i)
    if (!openSet.has(parent)) {
      // Parent is aggregated away — inherit its frontier (parents precede
      // children in the path-sorted layout, so it's already computed).
      frontier.set(n.path, frontier.get(parent) ?? parent)
    } else {
      // Open chain up to here: a closed dir is its own endpoint, an open dir
      // or file stands for itself.
      frontier.set(n.path, n.path)
    }
  }
  return frontier
}

/** Frontier for a pinned level: ancestors at `depth` segments, or the node itself. */
export function frontierAtDepth(layout: LayoutNode[], depth: number): Map<string, string> {
  const frontier = new Map<string, string>()
  for (const n of layout) {
    if (n.path === '') continue
    const parts = n.path.split('/')
    frontier.set(n.path, parts.length <= depth ? n.path : parts.slice(0, depth).join('/'))
  }
  return frontier
}

/**
 * Roll file→file import edges up to frontier pairs. Drops external and
 * unresolved edges, out-of-scope endpoints (absent from the frontier map,
 * e.g. hidden files in relevant scope), and self-edges. Deterministic order:
 * weight desc, then id asc.
 */
export function aggregateDeps(
  imports: ImportEdge[],
  frontier: ReadonlyMap<string, string>,
  maxEdges: number
): DepEdge[] {
  const acc = new Map<string, DepEdge>()
  for (const e of imports) {
    if (e.to === null || e.external) continue
    const a = frontier.get(e.from)
    const b = frontier.get(e.to)
    if (a === undefined || b === undefined || a === b) continue
    const id = `${a}→${b}`
    const cur = acc.get(id)
    if (cur) cur.weight += 1
    else acc.set(id, { a, b, weight: 1, id })
  }
  return [...acc.values()]
    .sort((x, y) => (y.weight !== x.weight ? y.weight - x.weight : x.id < y.id ? -1 : 1))
    .slice(0, maxEdges)
}
