import type { ImportEdge } from '../index/types.js'
import type { ArchMap } from '../arch/types.js'
import { archFrontier } from '../arch/resolve.js'
import { aggregateDeps, type DepEdge } from '../deps/aggregate.js'
import { categorize, type Category } from './categories.js'
import { shapeForCategory, SHAPE_SPEC, type Shape } from './shapes.js'

/**
 * Architecture layout — the base map (§8, architecture revision, 2026-08-24).
 * Replaces the squarified treemap: modules become labelled boundaries laid
 * out in import order (things nobody imports on top, foundations at the
 * bottom), and each module's files are packed into a grid inside its
 * boundary as category-shaped blocks.
 *
 * Pure function of `(map, imports, sizes)`. Coordinates come out in world
 * units already centred on the origin, so the renderer, the label overlay
 * and the dependency layer all read the same numbers. Stability invariants
 * (tested):
 *  - deterministic: same inputs → identical layout, every run
 *  - input-order independent: files and edges are re-sorted internally
 *  - a module's internal arrangement depends only on its own members, so
 *    edits elsewhere in the repo never reshuffle it
 */

export interface ArchFileNode {
  path: string
  name: string
  category: Category
  shape: Shape
  moduleId: string
  /** Footprint centre, world units. */
  x: number
  z: number
  /** Footprint extent, world units. */
  w: number
  d: number
  /** File size in bytes (0 when unknown) — drives block height. */
  size: number
  /** 0 = the module's most explanatory file. Drives label priority. */
  rank: number
  /** Called out by the architecture pass, and drawn at double width. */
  key: boolean
  role: string | null
}

export interface ArchModuleNode {
  id: string
  name: string
  description: string
  synthesized: boolean
  /** Boundary rectangle: top-left corner + extent, world units. */
  x: number
  z: number
  w: number
  d: number
  /** Import depth: 0 = imported by nobody in this map. */
  layer: number
  fileCount: number
  colorIndex: number
}

export interface ArchEdge extends DepEdge {
  /** True when the edge was dropped from the DAG to break a cycle. */
  back: boolean
}

export interface ArchLayout {
  modules: ArchModuleNode[]
  files: ArchFileNode[]
  edges: ArchEdge[]
  /** Overall extent, world units — what the camera frames on first load. */
  width: number
  depth: number
  source: string
}

/** Grid cell for one file. Key files span two cells across. */
const CELL = 24
const GUTTER = 3
const PAD = 16
/** Room above the first row for the module's name plate. */
const HEADER = 26
const MODULE_GAP = 76
const LAYER_GAP = 120
/** Continuation rows of one wrapped layer sit closer than layers do. */
const BAND_GAP = 54
/** Modules wider than they are deep read better under a top-down camera. */
const ASPECT = 1.8
const MAX_COLS = 16
const MAX_EDGES = 160
/**
 * Target width:depth of the finished diagram — a layer wraps to hold it.
 * Wider than a screen's aspect on purpose: the camera looks down at an
 * angle, so depth foreshortens by roughly a quarter before it is seen.
 */
const DIAGRAM_ASPECT = 2.4

export function computeArchLayout(
  map: ArchMap,
  imports: readonly ImportEdge[],
  sizes: ReadonlyMap<string, number> = new Map()
): ArchLayout {
  const edges = layerEdges(map, imports)
  const layer = assignLayers(map, edges)

  // Pack every module's files first — a module's size is a consequence of
  // what it holds, so rows can only be positioned once boxes are measured.
  const packs = new Map<string, Pack>()
  for (const m of map.modules) packs.set(m.id, packModule(m.files, m.keyFiles, sizes))

  const bands = wrapRows(orderRows(map, edges, layer), packs)

  const rowWidths = bands.map((b) =>
    b.ids.reduce((acc, id) => acc + packs.get(id)!.w, 0) + Math.max(0, b.ids.length - 1) * MODULE_GAP
  )
  const width = Math.max(...rowWidths, 1)
  const colorOf = new Map(map.modules.map((m, i) => [m.id, i]))

  const modules: ArchModuleNode[] = []
  const files: ArchFileNode[] = []
  let z = 0
  bands.forEach((band, bi) => {
    const row = band.ids
    if (row.length === 0) return
    if (bi > 0) z += band.first ? LAYER_GAP : BAND_GAP
    const rowDepth = Math.max(...row.map((id) => packs.get(id)!.d))
    let x = (width - rowWidths[bi]!) / 2
    for (const id of row) {
      const mod = map.modules.find((m) => m.id === id)!
      const pack = packs.get(id)!
      const mz = z + (rowDepth - pack.d) / 2
      modules.push({
        id,
        name: mod.name,
        description: mod.description,
        synthesized: mod.synthesized === true,
        x,
        z: mz,
        w: pack.w,
        d: pack.d,
        layer: layer.get(id) ?? bi,
        fileCount: mod.files.length,
        colorIndex: colorOf.get(id)!,
      })
      for (const cell of pack.cells) {
        files.push({
          ...cell,
          moduleId: id,
          x: x + cell.x,
          z: mz + cell.z,
        })
      }
      x += pack.w + MODULE_GAP
    }
    z += rowDepth
  })

  const depth = Math.max(z, 1)
  // Centre on the origin so the camera and every overlay share one frame.
  const dx = -width / 2
  const dz = -depth / 2
  for (const m of modules) {
    m.x += dx
    m.z += dz
  }
  for (const f of files) {
    f.x += dx
    f.z += dz
  }

  return { modules, files, edges, width, depth, source: map.source }
}

/** Aggregate file→file imports to module→module, flagging cycle-breakers. */
function layerEdges(map: ArchMap, imports: readonly ImportEdge[]): ArchEdge[] {
  const raw = aggregateDeps([...imports], archFrontier(map), MAX_EDGES)
  const adj = new Map<string, Set<string>>(map.modules.map((m) => [m.id, new Set<string>()]))
  const out: ArchEdge[] = []
  for (const e of raw) {
    if (!adj.has(e.a) || !adj.has(e.b)) continue
    const back = reaches(adj, e.b, e.a)
    if (!back) adj.get(e.a)!.add(e.b)
    out.push({ ...e, back })
  }
  return out
}

/** Longest-path layering over the acyclic edges; catch-alls sink to the floor. */
function assignLayers(map: ArchMap, edges: ArchEdge[]): Map<string, number> {
  const ids = map.modules.map((m) => m.id)
  const layer = new Map<string, number>(ids.map((id) => [id, 0]))
  const forward = edges.filter((e) => !e.back)
  let guard = ids.length * ids.length + 1
  for (let changed = true; changed && guard-- > 0; ) {
    changed = false
    for (const e of forward) {
      const want = layer.get(e.a)! + 1
      if (layer.get(e.b)! < want) {
        layer.set(e.b, want)
        changed = true
      }
    }
  }
  const maxLayer = Math.max(0, ...layer.values())
  for (const m of map.modules) {
    if (m.synthesized) layer.set(m.id, maxLayer === 0 && ids.length > 1 ? 1 : maxLayer)
  }
  return layer
}

/** Group modules into rows by layer, then barycentre-sort to cut crossings. */
function orderRows(map: ArchMap, edges: ArchEdge[], layer: Map<string, number>): string[][] {
  const ids = map.modules.map((m) => m.id)
  const maxLayer = Math.max(0, ...layer.values())
  const rows: string[][] = []
  for (let l = 0; l <= maxLayer; l++) rows.push(ids.filter((id) => layer.get(id) === l))

  const neighbors = new Map<string, string[]>(ids.map((id) => [id, []]))
  for (const e of edges) {
    neighbors.get(e.a)?.push(e.b)
    neighbors.get(e.b)?.push(e.a)
  }
  for (let pass = 0; pass < 4; pass++) {
    const pos = new Map<string, number>()
    for (const row of rows) row.forEach((id, i) => pos.set(id, i))
    for (const row of rows) {
      row.sort((a, b) => barycentre(a, neighbors, pos) - barycentre(b, neighbors, pos) || (a < b ? -1 : 1))
    }
  }
  return rows
}

/**
 * Split any layer too wide to read into stacked bands. A dozen sibling
 * modules on one line pushes the camera so far back that the file blocks
 * vanish; wrapping to roughly `DIAGRAM_ASPECT` keeps the whole diagram in
 * frame at a zoom where the blocks still have shape. Order within a layer is
 * preserved, so the barycentre pass's crossing reduction survives.
 */
function wrapRows(rows: string[][], packs: ReadonlyMap<string, Pack>): Band[] {
  const widthOf = (id: string): number => packs.get(id)!.w
  const all = rows.flat()
  if (all.length === 0) return []
  const totalW = all.reduce((acc, id) => acc + widthOf(id) + MODULE_GAP, 0)
  const avgDepth = all.reduce((acc, id) => acc + packs.get(id)!.d, 0) / all.length
  const widest = Math.max(...all.map(widthOf))
  const target = Math.max(widest, Math.sqrt(totalW * (avgDepth + LAYER_GAP) * DIAGRAM_ASPECT))

  const out: Band[] = []
  for (const row of rows) {
    if (row.length === 0) continue
    let ids: string[] = []
    let first = true
    let w = 0
    for (const id of row) {
      const next = w === 0 ? widthOf(id) : w + MODULE_GAP + widthOf(id)
      if (ids.length > 0 && next > target) {
        out.push({ ids, first })
        first = false
        ids = [id]
        w = widthOf(id)
      } else {
        ids.push(id)
        w = next
      }
    }
    out.push({ ids, first })
  }
  return out
}

function barycentre(
  id: string,
  neighbors: ReadonlyMap<string, string[]>,
  pos: ReadonlyMap<string, number>
): number {
  const ns = neighbors.get(id) ?? []
  const xs = ns.map((n) => pos.get(n)).filter((x): x is number => x !== undefined)
  return xs.length === 0 ? (pos.get(id) ?? 0) : xs.reduce((a, b) => a + b, 0) / xs.length
}

function reaches(adj: ReadonlyMap<string, Set<string>>, from: string, to: string): boolean {
  const seen = new Set<string>([from])
  const stack = [from]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur === to) return true
    for (const next of adj.get(cur) ?? []) {
      if (!seen.has(next)) {
        seen.add(next)
        stack.push(next)
      }
    }
  }
  return false
}

/** One rendered row: part of a layer, flagged when it opens that layer. */
interface Band {
  ids: string[]
  first: boolean
}

interface Pack {
  w: number
  d: number
  cells: Omit<ArchFileNode, 'moduleId'>[]
}

/**
 * Shelf-pack one module's files into a grid, module-local coordinates.
 * Key files lead and take a double-width cell so the named blocks are the
 * ones that read at a glance; everything else follows in path order, so no
 * file is ever missing from the map — the flight recorder needs somewhere to
 * light up for every path an agent touches.
 */
function packModule(
  members: readonly string[],
  keyFiles: readonly { path: string; role: string }[],
  sizes: ReadonlyMap<string, number>
): Pack {
  const roles = new Map(keyFiles.map((k) => [k.path, k.role]))
  const memberSet = new Set(members)
  const keys = keyFiles.map((k) => k.path).filter((p) => memberSet.has(p))
  const rest = [...members].sort().filter((p) => !roles.has(p))
  const ranked = [...new Set([...keys, ...rest])]

  const spans = ranked.map((p) => (roles.has(p) ? 2 : 1))
  const totalSpan = spans.reduce((a, b) => a + b, 0)
  const cols = Math.max(2, Math.min(MAX_COLS, Math.round(Math.sqrt(totalSpan * ASPECT))))

  const cells: Omit<ArchFileNode, 'moduleId'>[] = []
  let col = 0
  let row = 0
  ranked.forEach((path, i) => {
    const span = spans[i]!
    if (col + span > cols && col > 0) {
      col = 0
      row++
    }
    const category = categorize(path, false)
    const shape = shapeForCategory(category)
    const w = span * CELL - GUTTER
    const d = CELL - GUTTER
    cells.push({
      path,
      name: path.slice(path.lastIndexOf('/') + 1),
      category,
      shape,
      x: PAD + col * CELL + (span * CELL) / 2,
      z: HEADER + row * CELL + CELL / 2,
      w: w * SHAPE_SPEC[shape].fill,
      d: d * SHAPE_SPEC[shape].fill,
      size: sizes.get(path) ?? 0,
      rank: i,
      key: roles.has(path),
      role: roles.get(path) ?? null,
    })
    col += span
  })

  const rowCount = ranked.length === 0 ? 0 : row + 1
  return {
    w: PAD * 2 + cols * CELL,
    d: HEADER + PAD + rowCount * CELL,
    cells,
  }
}
