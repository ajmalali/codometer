import { hierarchy, pack, type HierarchyNode } from 'd3-hierarchy'
import type { FileEntry } from '../index/types.js'

export interface LayoutNode {
  /** Repo-relative posix path; '' is the repo root. */
  path: string
  name: string
  isDir: boolean
  depth: number
  x: number
  y: number
  r: number
}

interface TreeDatum {
  path: string
  name: string
  size: number
  children?: TreeDatum[]
}

export const LAYOUT_SIZE = 1000

/**
 * Deterministic circle-pack of the file tree — the stable base map (§8).
 *
 * Stability invariants (tested):
 *  - pure function: same file list → identical layout, every run
 *  - input-order independent: files are re-sorted internally
 *  - siblings ordered by name, never by size, so an edit that grows a file
 *    can't reshuffle its whole directory
 *  - a subtree's internal arrangement depends only on that subtree; changes
 *    elsewhere translate/scale it as a unit but never rearrange it
 *
 * Radius carries file size (r ∝ size^¼ via value = √bytes — compresses the
 * huge-file dynamic range so a lockfile can't dwarf the codebase).
 */
export function computeLayout(files: FileEntry[], size: number = LAYOUT_SIZE): LayoutNode[] {
  const rootDatum = buildTree(files)
  const root: HierarchyNode<TreeDatum> = hierarchy(rootDatum)
    .sum((d) => (d.children ? 0 : Math.sqrt(d.size + 1)))
    // Deterministic sibling order: by name. NOT by value — see invariants.
    .sort((a, b) => (a.data.name < b.data.name ? -1 : a.data.name > b.data.name ? 1 : 0))

  const packed = pack<TreeDatum>().size([size, size]).padding(3)(root)

  const out: LayoutNode[] = []
  packed.each((n) => {
    out.push({
      path: n.data.path,
      name: n.data.name,
      isDir: n.children !== undefined || n.data.path === '',
      depth: n.depth,
      x: round3(n.x),
      y: round3(n.y),
      r: round3(n.r),
    })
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
    parent.children!.push({ path: f.path, name: i === -1 ? f.path : f.path.slice(i + 1), size: f.size })
  }
  return root
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}
