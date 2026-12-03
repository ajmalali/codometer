import { useEffect, useMemo } from 'react'
import * as THREE from 'three'
import type { ArchFileNode, ArchLayout, ArchModuleNode } from '../../src/layout/arch-layout.js'
import { aggregateDeps, type DepEdge } from '../../src/deps/aggregate.js'
import { useStore } from './store.js'
import { RIM_Y, topY } from './world.js'

/**
 * The arrows between boundaries. At the default level these are the
 * module→module import edges the layout already aggregated: one arc per
 * pair, drawn boundary-edge to boundary-edge with a cone head at the target.
 * They are tubes rather than lines because WebGL ignores line width, and
 * weight has to be visible — a 90-import dependency should not look like a
 * 1-import one. `files` drops to raw file→file imports, and selecting a file
 * swaps in its call graph (bright out, dim in).
 *
 * Nothing here depends on the camera any more — the level is an explicit
 * control, so the geometry is a memo of `(layout, mode, selection)` instead
 * of a per-frame rebuild.
 */

const SAMPLES = 24
const RADIAL = 6
const ARC = new THREE.Color(0x58a6ff)
/** Cycle edges — the ones layering had to drop — read warm, not blue. */
const BACK = new THREE.Color(0xd29922)
const MAX_FILE_EDGES = 250

interface Arc {
  from: THREE.Vector3
  to: THREE.Vector3
  weight: number
  color: THREE.Color
  scale: number
  /** Base tube radius before weight scaling — module arcs are the heavy ones. */
  gauge: number
}

/** Where a ray from a module's centre leaves its boundary rectangle. */
function borderPoint(m: ArchModuleNode, tx: number, tz: number): THREE.Vector3 {
  const cx = m.x + m.w / 2
  const cz = m.z + m.d / 2
  const dx = tx - cx
  const dz = tz - cz
  if (dx === 0 && dz === 0) return new THREE.Vector3(cx, RIM_Y, cz)
  const sx = dx === 0 ? Infinity : m.w / 2 / Math.abs(dx)
  const sz = dz === 0 ? Infinity : m.d / 2 / Math.abs(dz)
  const s = Math.min(sx, sz)
  return new THREE.Vector3(cx + dx * s, RIM_Y, cz + dz * s)
}

function moduleArcs(layout: ArchLayout, selectedModule: string | null): Arc[] {
  const byId = new Map(layout.modules.map((m) => [m.id, m]))
  const out: Arc[] = []
  for (const e of layout.edges) {
    const a = byId.get(e.a)
    const b = byId.get(e.b)
    if (!a || !b) continue
    const touches = selectedModule === null || e.a === selectedModule || e.b === selectedModule
    out.push({
      from: borderPoint(a, b.x + b.w / 2, b.z + b.d / 2),
      to: borderPoint(b, a.x + a.w / 2, a.z + a.d / 2),
      weight: e.weight,
      color: e.back ? BACK : ARC,
      scale: touches ? 1 : 0.28,
      gauge: 1.4,
    })
  }
  return out
}

function fileArcs(edges: DepEdge[], byPath: Map<string, ArchFileNode>, scale: number): Arc[] {
  const out: Arc[] = []
  for (const e of edges) {
    const a = byPath.get(e.a)
    const b = byPath.get(e.b)
    if (!a || !b) continue
    out.push({
      from: new THREE.Vector3(a.x, topY(a, 0) + 1.5, a.z),
      to: new THREE.Vector3(b.x, topY(b, 0) + 1.5, b.z),
      weight: e.weight,
      color: ARC,
      scale,
      gauge: 0.5,
    })
  }
  return out
}

/** Group a selected file's call edges by counterpart file. */
function callEdges(
  calls: { out: { toFile: string | null }[]; in: { fromFile: string }[] },
  path: string
): { out: DepEdge[]; in: DepEdge[] } {
  const tally = (pairs: string[]): Map<string, number> => {
    const m = new Map<string, number>()
    for (const p of pairs) if (p !== path) m.set(p, (m.get(p) ?? 0) + 1)
    return m
  }
  const outW = tally(calls.out.flatMap((c) => (c.toFile ? [c.toFile] : [])))
  const inW = tally(calls.in.map((c) => c.fromFile))
  return {
    out: [...outW].map(([f, weight]) => ({ a: path, b: f, weight, id: `${path}→${f}` })),
    in: [...inW].map(([f, weight]) => ({ a: f, b: path, weight, id: `${f}→${path}` })),
  }
}

/**
 * Sample every arc into one interleaved tube buffer plus one cone head each.
 * Tubes are extruded by hand rather than via TubeGeometry + a merge helper:
 * one pass, one buffer, and the source→target gradient falls out of the ring
 * index for free.
 */
function build(arcs: Arc[]): {
  geometry: THREE.BufferGeometry | null
  heads: { matrix: THREE.Matrix4; color: THREE.Color }[]
} {
  const segs = SAMPLES - 1
  const perRing = RADIAL + 1
  const heads: { matrix: THREE.Matrix4; color: THREE.Color }[] = []
  const pos: number[] = []
  const nor: number[] = []
  const col: number[] = []
  const idx: number[] = []
  const maxW = arcs.reduce((m, a) => Math.max(m, a.weight), 1)

  const hi = new THREE.Vector3()
  const up = new THREE.Vector3(0, 1, 0)
  const sideways = new THREE.Vector3(1, 0, 0)
  const p = new THREE.Vector3()
  const tan = new THREE.Vector3()
  const nx = new THREE.Vector3()
  const bi = new THREE.Vector3()

  for (const arc of arcs) {
    const span = arc.from.distanceTo(arc.to)
    // A cubic with both handles straight up: the arc leaves and lands almost
    // vertically and spends its horizontal travel high, so it clears whatever
    // modules lie between instead of ploughing through them.
    const lift = Math.min(Math.max(0.42 * span, 46), 260)
    const curve = new THREE.CubicBezierCurve3(
      arc.from,
      hi.copy(arc.from).setY(arc.from.y + lift).clone(),
      hi.copy(arc.to).setY(arc.to.y + lift).clone(),
      arc.to
    )
    const radius = arc.gauge * (0.7 + 0.6 * Math.log2(1 + arc.weight)) * (0.4 + 0.6 * arc.scale)
    const bright = (0.5 + 0.5 * (arc.weight / maxW)) * arc.scale
    const base = pos.length / 3

    for (let i = 0; i <= segs; i++) {
      const u = i / segs
      curve.getPoint(u, p)
      curve.getTangent(u, tan).normalize()
      // A stable frame: world up, unless the arc is heading straight up.
      nx.crossVectors(Math.abs(tan.y) > 0.95 ? sideways : up, tan).normalize()
      bi.crossVectors(tan, nx).normalize()
      const g = (0.4 + 0.6 * u) * bright // dim at source → bright at target
      for (let j = 0; j < perRing; j++) {
        const a = ((j % RADIAL) / RADIAL) * Math.PI * 2
        const ca = Math.cos(a)
        const sa = Math.sin(a)
        const dx = nx.x * ca + bi.x * sa
        const dy = nx.y * ca + bi.y * sa
        const dz = nx.z * ca + bi.z * sa
        pos.push(p.x + dx * radius, p.y + dy * radius, p.z + dz * radius)
        nor.push(dx, dy, dz)
        col.push(arc.color.r * g, arc.color.g * g, arc.color.b * g)
      }
    }
    for (let i = 0; i < segs; i++) {
      for (let j = 0; j < RADIAL; j++) {
        const a0 = base + i * perRing + j
        const a1 = a0 + perRing
        idx.push(a0, a1, a0 + 1, a1, a1 + 1, a0 + 1)
      }
    }

    // Head on the final tangent, so the arrow reads as direction, not decoration.
    const tip = curve.getPoint(1)
    const dir = curve.getTangent(1).normalize()
    const size = (5 + Math.min(6, 2 * Math.log2(1 + arc.weight))) * (0.5 + 0.5 * arc.scale)
    heads.push({
      matrix: new THREE.Matrix4().compose(
        tip.addScaledVector(dir, -size * 0.45),
        new THREE.Quaternion().setFromUnitVectors(up, dir),
        new THREE.Vector3(size * 0.5, size, size * 0.5)
      ),
      color: arc.color.clone().multiplyScalar(0.45 + 0.55 * arc.scale),
    })
  }

  if (idx.length === 0) return { geometry: null, heads }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1))
  return { geometry, heads }
}

export function DepsLayer() {
  const archLayout = useStore((s) => s.archLayout)
  const depsMode = useStore((s) => s.depsMode)
  const imports = useStore((s) => s.imports)
  const selected = useStore((s) => s.selected)
  const selectedModule = useStore((s) => s.selectedModule)
  const calls = useStore((s) => s.calls)

  const arcs = useMemo<Arc[]>(() => {
    if (!archLayout || depsMode === 'off') return []
    const byPath = new Map(archLayout.files.map((f) => [f.path, f]))
    if (selected && calls?.path === selected && byPath.has(selected)) {
      const { out, in: incoming } = callEdges(calls, selected)
      return [...fileArcs(out, byPath, 1), ...fileArcs(incoming, byPath, 0.45)]
    }
    if (depsMode === 'files') {
      const identity = new Map(archLayout.files.map((f) => [f.path, f.path]))
      return fileArcs(aggregateDeps(imports ?? [], identity, MAX_FILE_EDGES), byPath, 0.8)
    }
    return moduleArcs(archLayout, selectedModule)
  }, [archLayout, depsMode, imports, selected, selectedModule, calls])

  const built = useMemo(() => build(arcs), [arcs])
  useEffect(() => () => built.geometry?.dispose(), [built])

  const material = useMemo(
    () => new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.92 }),
    []
  )
  useEffect(() => () => material.dispose(), [material])

  const tubes = useMemo(() => {
    if (!built.geometry) return null
    const obj = new THREE.Mesh(built.geometry, material)
    obj.renderOrder = 2
    obj.frustumCulled = false // arcs span the map; skip stale bounding spheres
    return obj
  }, [built, material])

  if (!tubes) return null
  return (
    <>
      <primitive object={tubes} />
      <ArrowHeads heads={built.heads} />
    </>
  )
}

function ArrowHeads({ heads }: { heads: { matrix: THREE.Matrix4; color: THREE.Color }[] }) {
  const mesh = useMemo(() => {
    const geo = new THREE.ConeGeometry(0.5, 1, 10)
    const obj = new THREE.InstancedMesh(
      geo,
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false }),
      Math.max(1, heads.length)
    )
    obj.renderOrder = 3
    obj.frustumCulled = false
    heads.forEach((h, i) => {
      obj.setMatrixAt(i, h.matrix)
      obj.setColorAt(i, h.color)
    })
    obj.instanceMatrix.needsUpdate = true
    if (obj.instanceColor) obj.instanceColor.needsUpdate = true
    return obj
  }, [heads])
  useEffect(
    () => () => {
      mesh.geometry.dispose()
      ;(mesh.material as THREE.Material).dispose()
    },
    [mesh]
  )
  return <primitive object={mesh} />
}
