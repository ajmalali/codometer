import type { ArchFileNode, ArchModuleNode } from '../../src/layout/arch-layout.js'
import { SHAPE_SPEC } from '../../src/layout/shapes.js'

/**
 * The height model for the architecture map. Plan position comes straight
 * out of `computeArchLayout` (already world-space, centred on the origin);
 * this module owns the vertical axis — how tall a block stands for its size,
 * how far churn lifts it, and where the boundary plates and their arrows
 * sit. Shared by the map, the label overlay and the dependency layer so
 * every layer anchors to the same geometry.
 */

/** Module boundary plate — a hair above the ground plane. */
export const FLOOR_Y = 0.35
/** Where a module's name plate and its arrows attach. */
export const RIM_Y = FLOOR_Y + 1.2

export function baseHeight(f: ArchFileNode): number {
  const bytes = 3 + Math.min(24, 3.2 * Math.log2(1 + f.size / 512))
  return Math.max(1.2, bytes * SHAPE_SPEC[f.shape].heightScale)
}

/** Repeated edits grow a block — the churn signal, bounded so it can't spike. */
export function churnHeight(f: ArchFileNode, touches: number): number {
  return baseHeight(f) + (touches > 0 ? Math.min(3.2 * Math.log2(1 + touches), 20) : 0)
}

export function topY(f: ArchFileNode, touches: number): number {
  return FLOOR_Y + churnHeight(f, touches)
}

/** Centre of a module's boundary, for labels and module-level arrows. */
export function moduleCentre(m: ArchModuleNode): [number, number] {
  return [m.x + m.w / 2, m.z + m.d / 2]
}
