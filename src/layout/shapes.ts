import type { Category } from './categories.js'

/**
 * Shape vocabulary for the architecture map (§8, architecture revision) —
 * the whiteboard convention where storage is a drum and logic is a box.
 * Every file gets a silhouette from its category, chosen to stay separable
 * from directly overhead (the map's resting camera): square, diamond,
 * circle, hexagon, triangle, octagon. Two shapes read by profile instead of
 * outline — the flat `sheet` and the rounded `dome` — which is what the
 * third dimension is for.
 *
 * Pure and deterministic: shape is a function of the path's category, and
 * nothing here knows about three.js. The renderer turns a `ShapeSpec` into
 * geometry; tests assert the vocabulary without a WebGL context.
 */

export type Shape =
  | 'box' // source — the plain "Logic" rectangle
  | 'diamond' // tests
  | 'cylinder' // data & storage — the classic database drum
  | 'hexagon' // config
  | 'cone' // scripts — one step of a pipeline
  | 'dome' // assets
  | 'sheet' // docs — a flat page
  | 'octagon' // vendor / generated
  | 'slab' // uncategorized — a low, quiet block

export const SHAPE_BY_CATEGORY: Record<Category, Shape> = {
  source: 'box',
  test: 'diamond',
  data: 'cylinder',
  config: 'hexagon',
  scripts: 'cone',
  assets: 'dome',
  docs: 'sheet',
  vendor: 'octagon',
  other: 'slab',
}

/** Stable order for the legend. */
export const SHAPE_ORDER: Shape[] = [
  'box', 'cylinder', 'diamond', 'hexagon', 'sheet', 'cone', 'dome', 'octagon', 'slab',
]

export const SHAPE_LABEL: Record<Shape, string> = {
  box: 'source',
  cylinder: 'data & storage',
  diamond: 'tests',
  hexagon: 'config',
  sheet: 'docs',
  cone: 'scripts',
  dome: 'assets',
  octagon: 'vendor/generated',
  slab: 'other',
}

/**
 * Geometry parameters, as plain numbers so the shared module stays free of
 * three.js. `sides` is the radial segment count of a prism; `0` means an
 * axis-aligned box and `-1` a dome (hemisphere).
 */
export interface ShapeSpec {
  sides: number
  /** Y-rotation (radians) that puts the silhouette in its canonical pose. */
  rotation: number
  /** Multiplier on the computed block height. */
  heightScale: number
  /** Share of the grid cell the footprint occupies. */
  fill: number
  /** Taper: top radius as a fraction of the bottom (1 = prism, 0 = cone). */
  taper: number
}

const QUARTER = Math.PI / 4

export const SHAPE_SPEC: Record<Shape, ShapeSpec> = {
  box: { sides: 0, rotation: 0, heightScale: 1, fill: 0.82, taper: 1 },
  // A 4-gon prism is a square standing on its corner — the diamond.
  diamond: { sides: 4, rotation: 0, heightScale: 0.95, fill: 0.92, taper: 1 },
  cylinder: { sides: 24, rotation: 0, heightScale: 1.15, fill: 0.86, taper: 1 },
  hexagon: { sides: 6, rotation: QUARTER, heightScale: 0.9, fill: 0.88, taper: 1 },
  cone: { sides: 4, rotation: QUARTER, heightScale: 1.25, fill: 0.9, taper: 0 },
  dome: { sides: -1, rotation: 0, heightScale: 0.75, fill: 0.84, taper: 1 },
  sheet: { sides: 0, rotation: 0, heightScale: 0.18, fill: 0.9, taper: 1 },
  octagon: { sides: 8, rotation: QUARTER / 2, heightScale: 0.7, fill: 0.8, taper: 1 },
  slab: { sides: 0, rotation: 0, heightScale: 0.4, fill: 0.66, taper: 1 },
}

export function shapeForCategory(category: Category): Shape {
  return SHAPE_BY_CATEGORY[category]
}
