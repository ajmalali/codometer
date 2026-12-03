import { useEffect, useRef, type RefObject } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import type { ArchFileNode, ArchModuleNode } from '../../src/layout/arch-layout.js'
import { projectedPx } from '../../src/deps/aggregate.js'
import { useStore } from './store.js'
import { moduleCss } from './colors.js'
import { RIM_Y, topY } from './world.js'

/**
 * Map labels as a projected DOM overlay: a fixed pool of divs in a
 * fullscreen layer, positioned by projecting anchors world→screen in
 * useFrame. React never re-renders per frame — all writes are imperative.
 * Module name plates sit on the near-left corner of their boundary and are
 * the last thing to fade out; file names appear closer in, key files first,
 * so a zoomed-out map reads as a system diagram and a zoomed-in one reads as
 * files.
 */

const MAX_MODULES = 18
const MAX_FILES = 28
const MODULE_MIN_PX = 44
const FILE_MIN_PX = 46
/** Key files earn their label sooner than the rest of the grid. */
const KEY_BOOST = 1.25
const TICK_MS = 100 // ~10 Hz — labels don't need 60 fps

interface Slot {
  el: HTMLDivElement
  key: string | null
}

function smoothstep(lo: number, hi: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)))
  return t * t * (3 - 2 * t)
}

function hide(s: Slot): void {
  if (s.key !== null) {
    s.key = null
    s.el.style.display = 'none'
  }
}

export function LabelLayer({ overlay }: { overlay: RefObject<HTMLDivElement | null> }) {
  const pool = useRef<Slot[]>([])
  const last = useRef(0)
  const vec = useRef(new THREE.Vector3())

  useEffect(() => {
    const host = overlay.current
    if (!host) return
    const slots: Slot[] = []
    for (let i = 0; i < MAX_MODULES + MAX_FILES; i++) {
      const el = document.createElement('div')
      el.className = i < MAX_MODULES ? 'map-label module' : 'map-label file'
      el.style.display = 'none'
      host.appendChild(el)
      slots.push({ el, key: null })
    }
    pool.current = slots
    return () => {
      for (const s of slots) s.el.remove()
      pool.current = []
    }
  }, [overlay])

  useFrame(({ camera, size }) => {
    const now = performance.now()
    if (now - last.current < TICK_MS) return
    last.current = now
    const slots = pool.current
    if (!slots.length) return

    const { archLayout, scene, selectedModule } = useStore.getState()
    if (!archLayout) {
      for (const s of slots) hide(s)
      return
    }
    const cam = camera as THREE.PerspectiveCamera
    const fovRad = (cam.fov * Math.PI) / 180
    const distTo = (x: number, z: number): number =>
      Math.sqrt((x - cam.position.x) ** 2 + cam.position.y ** 2 + (z - cam.position.z) ** 2)

    const mods: { m: ArchModuleNode; px: number }[] = []
    for (const m of archLayout.modules) {
      const px = projectedPx(m.w, Math.max(distTo(m.x + m.w / 2, m.z + m.d / 2), 1), fovRad, size.height)
      if (px >= MODULE_MIN_PX) mods.push({ m, px })
    }
    mods.sort((a, b) => b.px - a.px)

    const files: { f: ArchFileNode; px: number }[] = []
    for (const f of archLayout.files) {
      const raw = projectedPx(f.w, Math.max(distTo(f.x, f.z), 1), fovRad, size.height)
      // A file the agent is actively working on labels itself regardless of
      // zoom — but only while it is genuinely hot, or a long session leaves
      // half the repo named at once.
      const hot = (scene?.heat.get(f.path) ?? 0) > 0.35
      const px = raw * (f.key ? KEY_BOOST : 1) * (hot ? 2.2 : 1)
      if (px >= FILE_MIN_PX) files.push({ f, px })
    }
    files.sort((a, b) => b.px - a.px)

    // Greedy anchor-collision rejection: bigger anchors place first, so a
    // module plate suppresses a file name crowding the same spot.
    const placed: { x: number; y: number }[] = []
    const v = vec.current
    let slot = 0

    const project = (x: number, y: number, z: number): [number, number] | null => {
      v.set(x, y, z).project(camera)
      if (v.z > 1) return null
      const sx = (v.x * 0.5 + 0.5) * size.width
      const sy = (-v.y * 0.5 + 0.5) * size.height
      if (sx < -60 || sx > size.width + 60 || sy < -20 || sy > size.height + 20) return null
      for (const p of placed) {
        if (Math.abs(p.x - sx) < 96 && Math.abs(p.y - sy) < 15) return null
      }
      return [sx, sy]
    }

    const fill = (
      s: Slot,
      key: string,
      text: string,
      sx: number,
      sy: number,
      opacity: number,
      color: string | null,
      place: 'module' | 'file'
    ): void => {
      if (s.key !== key) {
        s.key = key
        s.el.textContent = text
      }
      s.el.style.display = 'block'
      s.el.style.opacity = String(opacity)
      if (color !== null) s.el.style.color = color
      // File names float above their block; module plates hang just outside
      // the near edge of the boundary, the way a drawing labels a region.
      s.el.style.transform =
        place === 'file'
          ? `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`
          : `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(0, 5px)`
    }

    for (const { m, px } of mods) {
      if (slot >= MAX_MODULES) break
      // Near-left corner of the boundary — the diagram's own name plate.
      const at = project(m.x + 2, RIM_Y, m.z + m.d)
      if (!at) continue
      placed.push({ x: at[0], y: at[1] })
      const dim = selectedModule !== null && selectedModule !== m.id
      fill(
        slots[slot++]!,
        `m:${m.id}`,
        m.name,
        at[0],
        at[1],
        (dim ? 0.4 : 0.95) * smoothstep(MODULE_MIN_PX, MODULE_MIN_PX * 1.5, px),
        moduleCss(m.colorIndex, m.synthesized),
        'module'
      )
    }
    const modsUsed = slot

    slot = MAX_MODULES
    for (const { f, px } of files) {
      if (slot >= slots.length) break
      const at = project(f.x, topY(f, scene?.touched.get(f.path) ?? 0) + 2, f.z)
      if (!at) continue
      placed.push({ x: at[0], y: at[1] })
      fill(
        slots[slot++]!,
        `f:${f.path}`,
        f.name,
        at[0],
        at[1],
        0.9 * smoothstep(FILE_MIN_PX, FILE_MIN_PX * 1.6, px),
        null,
        'file'
      )
    }
    const filesEnd = slot

    for (let i = modsUsed; i < MAX_MODULES; i++) hide(slots[i]!)
    for (let i = filesEnd; i < slots.length; i++) hide(slots[i]!)
  })

  return null
}
