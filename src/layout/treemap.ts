import { hierarchy, treemap, treemapSquarify, type HierarchyNode } from 'd3-hierarchy'
import type { FileEntry } from '../index/types.js'
import { categorize, type Category } from './categories.js'

export interface LayoutNode {
  /** Repo-relative posix path; '' is the repo root. */
  path: string
  name: string
  isDir: boolean
  depth: number
  category: Category
  /** Left/top edge in layout space (0..LAYOUT_SIZE). */
  x: number
  y: number
  w: number
  h: number
  /** File size in bytes; absent for directories. */
  size?: number
  /** Carried through from the scanner ('all' scope only). */
  hidden?: boolean
  ignored?: boolean
}

interface TreeDatum {
  path: string
  name: string
  size: number
  hidden?: boolean
  ignored?: boolean
  children?: TreeDatum[]
}

export const LAYOUT_SIZE = 1000

/**
 * Deterministic squarified treemap of the file tree — the stable base map (§8,
 * squares revision). Every node is an axis-aligned rectangle; children tile
 * their parent's rectangle.
 *
 * Stability invariants (tested):
 *  - pure function: same file list → identical layout, every run
 *  - input-order independent: files are re-sorted internally
 *  - siblings ordered by name, never by size, so an edit that grows a file
 *    can't reshuffle its whole directory
 *
 * Area carries file size (area ∝ √bytes — compresses the huge-file dynamic
 * range so a lockfile can't dwarf the codebase).
 */
export function computeLayout(files: FileEntry[], size: number = LAYOUT_SIZE): LayoutNode[] {
  const rootDatum = buildTree(files)
  const root: HierarchyNode<TreeDatum> = hierarchy(rootDatum)
    .sum((d) => (d.children ? 0 : Math.sqrt(d.size + 1)))
    // Deterministic sibling order: by name. NOT by value — see invariants.
    .sort((a, b) => (a.data.name < b.data.name ? -1 : a.data.name > b.data.name ? 1 : 0))

  const laid = treemap<TreeDatum>()
    .tile(treemapSquarify)
    .size([size, size])
    .paddingOuter(3)
    .paddingInner(2)(root)

  const out: LayoutNode[] = []
  laid.each((n) => {
    const isDir = n.children !== undefined || n.data.path === ''
    const node: LayoutNode = {
      path: n.data.path,
      name: n.data.name,
      isDir,
      depth: n.depth,
      category: categorize(n.data.path, isDir),
      x: round3(n.x0),
      y: round3(n.y0),
      w: round3(Math.max(0, n.x1 - n.x0)),
      h: round3(Math.max(0, n.y1 - n.y0)),
    }
    if (!isDir) node.size = n.data.size
    const hidden = n.data.hidden || n.data.path.split('/').some((s) => s.startsWith('.'))
    if (hidden && n.data.path !== '') node.hidden = true
    if (n.data.ignored) node.ignored = true
    out.push(node)
  })
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return out
}

function buildTree(files: FileEntry[]): TreeDatum {
  const root: TreeDatum = { path: '', name: '', size: 0, children: [] }
  const dirs = new Map<string, TreeDatum>([['', root]])

  const dirFor = (path: string): TreeDatum => {
    const existing = dirs.get(path)
    if (existing) return existing
    const i = path.lastIndexOf('/')
    const parent = dirFor(i === -1 ? '' : path.slice(0, i))
    const node: TreeDatum = { path, name: i === -1 ? path : path.slice(i + 1), size: 0, children: [] }
    parent.children!.push(node)
    dirs.set(path, node)
    return node
  }

  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const i = f.path.lastIndexOf('/')
    const parent = dirFor(i === -1 ? '' : f.path.slice(0, i))
    const leaf: TreeDatum = { path: f.path, name: i === -1 ? f.path : f.path.slice(i + 1), size: f.size }
    if (f.hidden) leaf.hidden = true
    if (f.ignored) leaf.ignored = true
    parent.children!.push(leaf)
  }
  return root
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}
