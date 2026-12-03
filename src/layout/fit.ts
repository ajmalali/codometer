/**
 * Camera framing for the architecture map — pure, so it can be tested without
 * a WebGL context (§8: the camera never appears in layout code; here the
 * camera IS the subject, so it is expressed as plain numbers instead).
 *
 * Framing by measurement, not by formula: perspective makes the near row far
 * larger on screen than the far one, and the HUD claims fixed pixel bands on
 * every side, so any closed-form distance is a little wrong. Instead we
 * binary-search the smallest distance whose projected bounds fit the visible
 * rectangle, nudge the orbit target until those bounds are centred in it, and
 * repeat until both hold.
 */

/** Pixel bands around the canvas that the HUD covers. */
export interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}

export interface FitOpts {
  /** Vertical field of view, degrees. */
  fov: number
  /** Camera pitch above the ground plane, radians. */
  pitch: number
  /** Headroom above the ground for the tallest block, world units. */
  headroom: number
  insets: Insets
}

export interface FitResult {
  /** Distance from the orbit target to the camera. */
  dist: number
  /** Orbit target on the ground plane. */
  tx: number
  tz: number
}

/** Screen-space bounds of the projected box, or null if any corner is out. */
export interface ProjectedBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

const PASSES = 5
const BISECTIONS = 30
const MIN_DIST = 40
const MAX_DIST = 200_000

/**
 * Project the corners of a `width × depth` box centred on the origin, as seen
 * from a camera orbiting `(tx, 0, tz)` at `dist`. Returns null when anything
 * lands behind the camera.
 */
export function projectBounds(
  box: { width: number; depth: number },
  viewport: { width: number; height: number },
  opts: FitOpts,
  fit: FitResult
): ProjectedBounds | null {
  const { fov, pitch, headroom } = opts
  const halfFov = Math.tan(((fov * Math.PI) / 180) / 2)
  const aspect = viewport.width / Math.max(1, viewport.height)
  const sin = Math.sin(pitch)
  const cos = Math.cos(pitch)
  // Camera basis, three.js lookAt convention: z points back toward the eye.
  const cam = { x: fit.tx, y: fit.dist * sin, z: fit.tz + fit.dist * cos }

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const px of [-box.width / 2, box.width / 2]) {
    for (const pz of [-box.depth / 2, box.depth / 2]) {
      for (const py of [0, headroom]) {
        const vx = px - cam.x
        const vy = py - cam.y
        const vz = pz - cam.z
        const xc = vx // basis x is (1, 0, 0)
        const yc = vy * cos - vz * sin // basis y is (0, cos, -sin)
        const zc = vy * sin + vz * cos // basis z is (0, sin, cos)
        if (zc >= -1e-6) return null // at or behind the camera plane
        const ndcX = xc / (-zc * halfFov * aspect)
        const ndcY = yc / (-zc * halfFov)
        const sx = (ndcX * 0.5 + 0.5) * viewport.width
        const sy = (-ndcY * 0.5 + 0.5) * viewport.height
        minX = Math.min(minX, sx)
        maxX = Math.max(maxX, sx)
        minY = Math.min(minY, sy)
        maxY = Math.max(maxY, sy)
      }
    }
  }
  return { minX, maxX, minY, maxY }
}

export function fitView(
  box: { width: number; depth: number },
  viewport: { width: number; height: number },
  opts: FitOpts
): FitResult {
  const { insets } = opts
  const left = insets.left
  const right = Math.max(left + 40, viewport.width - insets.right)
  const top = insets.top
  const bottom = Math.max(top + 40, viewport.height - insets.bottom)
  const halfFov = Math.tan(((opts.fov * Math.PI) / 180) / 2)

  const inside = (b: ProjectedBounds | null): boolean =>
    b !== null && b.minX >= left && b.maxX <= right && b.minY >= top && b.maxY <= bottom

  const fit: FitResult = { dist: 1000, tx: 0, tz: 0 }
  for (let pass = 0; pass < PASSES; pass++) {
    let lo = MIN_DIST
    let hi = MAX_DIST
    for (let i = 0; i < BISECTIONS; i++) {
      const mid = (lo + hi) / 2
      if (inside(projectBounds(box, viewport, opts, { ...fit, dist: mid }))) hi = mid
      else lo = mid
    }
    fit.dist = hi
    const at = projectBounds(box, viewport, opts, fit)
    if (!at) break
    // Recentre on the visible rectangle. Moving the orbit target right or
    // toward the viewer slides the image left or up by the same amount.
    const worldPerPx = (2 * fit.dist * halfFov) / viewport.height
    fit.tx += (((at.minX + at.maxX) / 2 - (left + right) / 2) * worldPerPx) / 1
    fit.tz += (((at.minY + at.maxY) / 2 - (top + bottom) / 2) * worldPerPx) / Math.sin(opts.pitch)
  }
  return fit
}
