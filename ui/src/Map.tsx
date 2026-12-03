import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { ArchFileNode, ArchLayout, ArchModuleNode } from '../../src/layout/arch-layout.js'
import { SHAPE_ORDER, SHAPE_SPEC, type Shape } from '../../src/layout/shapes.js'
import { fitView, type FitOpts } from '../../src/layout/fit.js'
import type { SessionScene } from '../../src/replay/scene.js'
import { useStore } from './store.js'
import { categoryHex, moduleHex, sessionHex } from './colors.js'
import { FLOOR_Y, RIM_Y, baseHeight, churnHeight, topY } from './world.js'
import { LabelLayer } from './Labels.js'
import { DepsLayer } from './DepsLayer.js'

/**
 * The architecture map (§8, architecture revision 2026-08-24). Modules are
 * dashed boundaries standing on the ground plane; each file inside one is a
 * block whose silhouette comes from its category — a drum for storage, a
 * plain box for source, a diamond for tests — extruded by size and grown by
 * churn. Layout is the pure `computeArchLayout`; this file is geometry,
 * picking, and the replay overlay. Text stays flat: names come from the
 * projected DOM overlay (Labels.tsx), detail from the side panel.
 */

export function MapCanvas() {
  const archLayout = useStore((s) => s.archLayout)
  const overlayRef = useRef<HTMLDivElement>(null)
  // Fog has to scale with the diagram: a fixed range that flatters a small
  // repo swallows a large one whole at its own resting camera distance.
  const span = archLayout ? Math.hypot(archLayout.width, archLayout.depth) : 2000

  return (
    <>
      <Canvas
        dpr={[1, 2]}
        camera={{ position: [0, 700, 620], fov: 46, near: 1, far: 12000 }}
        onPointerMissed={() => {
          useStore.getState().select(null)
          useStore.getState().selectModule(null)
        }}
      >
        <color attach="background" args={['#0b0e14']} />
        <fog attach="fog" args={['#0b0e14', span * 1.6, span * 4.5]} />
        <ambientLight intensity={0.9} />
        <directionalLight position={[380, 820, 300]} intensity={1.05} />
        <directionalLight position={[-420, 380, -260]} intensity={0.35} />
        <Controls />
        {archLayout && (
          <>
            <Ground layout={archLayout} />
            <ModuleFloors modules={archLayout.modules} />
            <ModuleBounds modules={archLayout.modules} />
            <FileShapes files={archLayout.files} />
            <DepsLayer />
            <SessionLayer files={archLayout.files} />
          </>
        )}
        <LabelLayer overlay={overlayRef} />
      </Canvas>
      <div className="map-labels" ref={overlayRef} />
    </>
  )
}

/** Resting camera pitch, radians above the ground plane. */
const PITCH = 0.86
/** Framing budget: the HUD bands the diagram must stay clear of. */
const FIT: Omit<FitOpts, 'fov'> = {
  pitch: PITCH,
  headroom: 60,
  insets: { top: 62, right: 28, bottom: 156, left: 250 },
}

function Controls() {
  const { camera, gl, size } = useThree()
  const ref = useRef<OrbitControls | null>(null)
  const goal = useRef<{ target: THREE.Vector3; pos: THREE.Vector3 } | null>(null)
  const flyTo = useStore((s) => s.flyTo)
  const archLayout = useStore((s) => s.archLayout)
  const framed = useRef('')

  useEffect(() => {
    const c = new OrbitControls(camera, gl.domElement)
    c.target.set(0, 0, 0)
    c.enableDamping = true
    c.dampingFactor = 0.12
    c.maxPolarAngle = 1.4
    c.minDistance = 40
    c.maxDistance = 12000
    c.addEventListener('start', () => {
      goal.current = null
    })
    ref.current = c
    return () => c.dispose()
  }, [camera, gl])

  /**
   * Frame the whole diagram — once per shape of it. Regenerating the module
   * map redraws the world, so that re-frames; panning and orbiting do not.
   * The fit itself is pure and tested (src/layout/fit.ts).
   */
  useEffect(() => {
    const c = ref.current
    if (!archLayout || !c || size.height === 0) return
    const shape = `${archLayout.source}:${archLayout.modules.length}:${Math.round(archLayout.width)}`
    if (framed.current === shape) return
    framed.current = shape
    const cam = camera as THREE.PerspectiveCamera
    const view = fitView(
      { width: archLayout.width, depth: archLayout.depth },
      { width: size.width, height: size.height },
      { ...FIT, fov: cam.fov }
    )
    c.target.set(view.tx, 0, view.tz)
    cam.position.set(view.tx, view.dist * Math.sin(PITCH), view.tz + view.dist * Math.cos(PITCH))
  }, [archLayout, camera, size])

  // Fly-to: frame the block, keeping the current orbit direction.
  useEffect(() => {
    const c = ref.current
    if (!flyTo || !c) return
    const n = useStore.getState().archLayout?.files.find((x) => x.path === flyTo.path)
    if (!n) return
    const target = new THREE.Vector3(n.x, 0, n.z)
    const offset = camera.position.clone().sub(c.target)
    if (offset.lengthSq() < 1) offset.set(0, 1, 0.7)
    offset.setLength(150)
    goal.current = { target, pos: target.clone().add(offset) }
  }, [flyTo, camera])

  useFrame(() => {
    const c = ref.current
    if (!c) return
    const g = goal.current
    if (g) {
      c.target.lerp(g.target, 0.09)
      camera.position.lerp(g.pos, 0.09)
      if (c.target.distanceTo(g.target) < 0.5 && camera.position.distanceTo(g.pos) < 1) {
        goal.current = null
      }
    }
    c.update()
  })
  return null
}

function Ground({ layout }: { layout: ArchLayout }) {
  const size = Math.max(layout.width, layout.depth) * 2.2
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.4, 0]}>
      <planeGeometry args={[size, size]} />
      <meshBasicMaterial color="#0d1219" />
    </mesh>
  )
}

const FLOOR_BASE = new THREE.Color(0x0f1622)
const tmpMatrix = new THREE.Matrix4()
const tmpColor = new THREE.Color()
const tmpHot = new THREE.Color()
const tmpQuat = new THREE.Quaternion()
const tmpPos = new THREE.Vector3()
const tmpScale = new THREE.Vector3()
const Y_AXIS = new THREE.Vector3(0, 1, 0)

/** The tinted plate each module's files stand on — one instanced draw. */
function ModuleFloors({ modules }: { modules: ArchModuleNode[] }) {
  const meshRef = useRef<THREE.InstancedMesh>(null)
  const selectedModule = useStore((s) => s.selectedModule)

  useLayoutEffect(() => {
    const mesh = meshRef.current
    if (!mesh) return
    modules.forEach((m, i) => {
      tmpMatrix.compose(
        tmpPos.set(m.x + m.w / 2, FLOOR_Y / 2, m.z + m.d / 2),
        tmpQuat.identity(),
        tmpScale.set(m.w, FLOOR_Y, m.d)
      )
      mesh.setMatrixAt(i, tmpMatrix)
    })
    mesh.instanceMatrix.needsUpdate = true
    mesh.computeBoundingSphere()
  }, [modules])

  useEffect(() => {
    const mesh = meshRef.current
    if (!mesh) return
    modules.forEach((m, i) => {
      tmpColor
        .setHex(moduleHex(m.colorIndex, m.synthesized))
        .lerp(FLOOR_BASE, selectedModule === m.id ? 0.82 : 0.94)
      mesh.setColorAt(i, tmpColor)
    })
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
  }, [modules, selectedModule])

  return (
    <instancedMesh
      key={modules.length}
      ref={meshRef}
      args={[undefined, undefined, Math.max(1, modules.length)]}
      onClick={(e: ThreeEvent<MouseEvent>) => {
        if (e.instanceId === undefined) return
        e.stopPropagation()
        const m = modules[e.instanceId]
        if (m) useStore.getState().selectModule(m.id === selectedModule ? null : m.id)
      }}
    >
      <boxGeometry args={[1, 1, 1]} />
      <meshLambertMaterial />
    </instancedMesh>
  )
}

const DASH = 10
const GAP = 7
const RAIL_W = 2.2
const RAIL_H = 1.6

/** One dashed side, emitted as thin rails into an instanced-box buffer. */
function dashSide(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  out: { x: number; z: number; len: number; angle: number }[]
): void {
  const len = Math.hypot(bx - ax, bz - az)
  if (len < 1) return
  const angle = Math.atan2(bx - ax, bz - az)
  // Distribute the remainder so every side starts and ends on a dash.
  const n = Math.max(1, Math.round((len + GAP) / (DASH + GAP)))
  const dash = (len - GAP * (n - 1)) / n
  for (let k = 0; k < n; k++) {
    const t = (k * (dash + GAP) + dash / 2) / len
    out.push({ x: ax + (bx - ax) * t, z: az + (bz - az) * t, len: dash, angle })
  }
}

/**
 * All module boundaries as one instanced draw of dash rails. Real boxes
 * rather than lines: WebGL caps line width at one pixel, and a boundary that
 * thins to a hairline at map zoom stops reading as a boundary at all.
 */
function ModuleBounds({ modules }: { modules: ArchModuleNode[] }) {
  const selectedModule = useStore((s) => s.selectedModule)
  const dashes = useMemo(() => {
    const out: { x: number; z: number; len: number; angle: number; module: string; colorIndex: number; synthesized: boolean }[] = []
    for (const m of modules) {
      const side: { x: number; z: number; len: number; angle: number }[] = []
      const x0 = m.x
      const x1 = m.x + m.w
      const z0 = m.z
      const z1 = m.z + m.d
      dashSide(x0, z0, x1, z0, side)
      dashSide(x1, z0, x1, z1, side)
      dashSide(x1, z1, x0, z1, side)
      dashSide(x0, z1, x0, z0, side)
      for (const d of side)
        out.push({ ...d, module: m.id, colorIndex: m.colorIndex, synthesized: m.synthesized })
    }
    return out
  }, [modules])

  const meshRef = useRef<THREE.InstancedMesh>(null)

  useLayoutEffect(() => {
    const mesh = meshRef.current
    if (!mesh) return
    dashes.forEach((d, i) => {
      tmpMatrix.compose(
        tmpPos.set(d.x, RIM_Y, d.z),
        tmpQuat.setFromAxisAngle(Y_AXIS, d.angle),
        tmpScale.set(RAIL_W, RAIL_H, d.len)
      )
      mesh.setMatrixAt(i, tmpMatrix)
    })
    mesh.instanceMatrix.needsUpdate = true
    mesh.computeBoundingSphere()
  }, [dashes])

  useEffect(() => {
    const mesh = meshRef.current
    if (!mesh) return
    dashes.forEach((d, i) => {
      const dim = selectedModule !== null && selectedModule !== d.module
      tmpColor.setHex(moduleHex(d.colorIndex, d.synthesized)).multiplyScalar(dim ? 0.35 : 1)
      mesh.setColorAt(i, tmpColor)
    })
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
  }, [dashes, selectedModule])

  return (
    <instancedMesh
      key={dashes.length}
      ref={meshRef}
      args={[undefined, undefined, Math.max(1, dashes.length)]}
      raycast={() => null}
    >
      <boxGeometry args={[1, 1, 1]} />
      <meshBasicMaterial />
    </instancedMesh>
  )
}

/**
 * Unit geometry per shape, normalized to x,z ∈ [-0.5, 0.5] and y ∈ [0, 1] so
 * one instance matrix (footprint, height, footprint) works for every shape.
 */
function unitGeometry(shape: Shape): THREE.BufferGeometry {
  const { sides, taper } = SHAPE_SPEC[shape]
  const geo =
    sides === 0
      ? new THREE.BoxGeometry(1, 1, 1)
      : sides === -1
        ? new THREE.SphereGeometry(0.5, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2)
        : new THREE.CylinderGeometry(0.5 * taper, 0.5, 1, sides)
  geo.computeBoundingBox()
  const bb = geo.boundingBox!
  const h = Math.max(bb.max.y - bb.min.y, 1e-6)
  geo.translate(0, -bb.min.y, 0)
  geo.scale(1, 1 / h, 1)
  return geo
}

const BASE_COLOR = new THREE.Color(0x2b3345)

/** Category-tinted base color, muted so replay heat still dominates. */
function baseColorInto(out: THREE.Color, f: ArchFileNode): void {
  out.setHex(categoryHex(f.category)).lerp(BASE_COLOR, f.category === 'other' ? 0.78 : 0.4)
  if (!f.key) out.lerp(BASE_COLOR, 0.22)
  // Slight per-file lightness variance so a grid of blocks has texture.
  let hash = 0
  for (let c = 0; c < f.path.length; c++) hash = (hash * 31 + f.path.charCodeAt(c)) >>> 0
  out.offsetHSL(0, 0, ((hash % 100) / 100 - 0.5) * 0.05)
}

function FileShapes({ files }: { files: ArchFileNode[] }) {
  const groups = useMemo(() => {
    const by = new Map<Shape, ArchFileNode[]>()
    for (const f of files) {
      const list = by.get(f.shape)
      if (list) list.push(f)
      else by.set(f.shape, [f])
    }
    return SHAPE_ORDER.filter((s) => by.has(s)).map((s) => ({ shape: s, files: by.get(s)! }))
  }, [files])

  return (
    <>
      {groups.map((g) => (
        <ShapeGroup key={g.shape} shape={g.shape} files={g.files} />
      ))}
    </>
  )
}

function ShapeGroup({ shape, files }: { shape: Shape; files: ArchFileNode[] }) {
  const meshRef = useRef<THREE.InstancedMesh>(null)
  const heights = useRef<Float32Array>(new Float32Array(0))
  const wasHot = useRef<Set<number>>(new Set())
  const scene = useStore((s) => s.scene)
  const selected = useStore((s) => s.selected)
  const selectedModule = useStore((s) => s.selectedModule)

  const geometry = useMemo(() => unitGeometry(shape), [shape])
  useEffect(() => () => geometry.dispose(), [geometry])
  const rotation = SHAPE_SPEC[shape].rotation

  const write = (mesh: THREE.InstancedMesh, i: number, f: ArchFileNode, h: number): void => {
    tmpMatrix.compose(
      tmpPos.set(f.x, FLOOR_Y, f.z),
      tmpQuat.setFromAxisAngle(Y_AXIS, rotation),
      tmpScale.set(f.w, h, f.d)
    )
    mesh.setMatrixAt(i, tmpMatrix)
  }

  // Static base: matrices + colors, once per layout.
  useLayoutEffect(() => {
    const mesh = meshRef.current
    if (!mesh) return
    heights.current = new Float32Array(files.length)
    wasHot.current = new Set()
    files.forEach((f, i) => {
      const h = baseHeight(f)
      heights.current[i] = h
      write(mesh, i, f, h)
      baseColorInto(tmpColor, f)
      mesh.setColorAt(i, tmpColor)
    })
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    mesh.computeBoundingSphere()
  }, [files, geometry])

  // Replay-driven overlay: heat tint + churn height, applied on scene ticks.
  useEffect(() => {
    const mesh = meshRef.current
    if (!mesh || heights.current.length !== files.length) return
    const nowHot = new Set<number>()
    let matrixDirty = false
    files.forEach((f, i) => {
      const heat = scene?.heat.get(f.path) ?? 0
      const touches = scene?.touched.get(f.path) ?? 0
      const isSelected = selected === f.path
      const dim = selectedModule !== null && f.moduleId !== selectedModule

      const target = churnHeight(f, touches)
      if (Math.abs(target - heights.current[i]!) > 0.05) {
        heights.current[i] = target
        write(mesh, i, f, target)
        matrixDirty = true
      }

      if (heat > 0.005 || isSelected || dim) nowHot.add(i)
      else if (!wasHot.current.has(i)) return // stayed cold and undimmed

      baseColorInto(tmpColor, f)
      if (heat > 0.005) {
        tmpHot.setHex(sessionHex(scene?.hotSession.get(f.path) ?? null))
        tmpColor.lerp(tmpHot, 0.25 + 0.75 * Math.min(1, Math.pow(heat, 0.6)))
      }
      if (dim) tmpColor.lerp(BASE_COLOR, 0.55)
      if (isSelected) tmpColor.offsetHSL(0, 0, 0.24)
      mesh.setColorAt(i, tmpColor)
    })
    wasHot.current = nowHot
    if (matrixDirty) mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
  }, [scene, files, selected, selectedModule])

  return (
    <instancedMesh
      key={`${shape}:${files.length}`}
      ref={meshRef}
      args={[geometry, undefined, files.length]}
      onPointerMove={(e: ThreeEvent<PointerEvent>) => {
        if (e.instanceId === undefined) return
        e.stopPropagation()
        const f = files[e.instanceId]
        if (f)
          useStore
            .getState()
            .setHover({ path: f.path, x: e.nativeEvent.clientX, y: e.nativeEvent.clientY })
      }}
      onPointerOut={() => useStore.getState().setHover(null)}
      onClick={(e: ThreeEvent<MouseEvent>) => {
        if (e.instanceId === undefined) return
        e.stopPropagation()
        const f = files[e.instanceId]
        if (f) useStore.getState().select(f.path)
      }}
    >
      <meshLambertMaterial />
    </instancedMesh>
  )
}

function SessionLayer({ files }: { files: ArchFileNode[] }) {
  const scene = useStore((s) => s.scene)
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files])
  if (!scene) return null
  return (
    <>
      {scene.sessions
        .filter((s) => s.trail.length > 0 && s.active)
        .map((s) => (
          <SessionMarker key={s.sessionId} session={s} byPath={byPath} t={scene.t} />
        ))}
    </>
  )
}

function SessionMarker({
  session,
  byPath,
  t,
}: {
  session: SessionScene
  byPath: Map<string, ArchFileNode>
  t: number
}) {
  const scene = useStore((s) => s.scene)
  const color = useMemo(() => sessionHex(session.sessionId), [session.sessionId])
  const group = useRef<THREE.Group>(null)
  const target = useMemo(() => {
    const n = session.cursorPath ? byPath.get(session.cursorPath) : undefined
    if (!n) return null
    return new THREE.Vector3(n.x, topY(n, scene?.touched.get(n.path) ?? 0) + 6, n.z)
  }, [session.cursorPath, byPath, scene])

  // Presentation-only smoothing: glide the beacon between files, bob gently.
  useFrame((state) => {
    const g = group.current
    if (!g || !target) return
    if (g.position.lengthSq() === 0) g.position.copy(target)
    g.position.lerp(target, 0.12)
    g.position.y = target.y + Math.sin(state.clock.elapsedTime * 3) * 1.2
    g.rotation.y += 0.02
  })

  const trailObj = useMemo(() => {
    const pts: THREE.Vector3[] = []
    for (const p of session.trail) {
      const n = byPath.get(p.path)
      if (n) pts.push(new THREE.Vector3(n.x, topY(n, 0) + 2, n.z))
    }
    if (pts.length < 2) return null
    const geo = new THREE.BufferGeometry().setFromPoints(pts)
    return new THREE.Line(
      geo,
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.45 })
    )
  }, [session.trail, byPath, color])
  useEffect(() => {
    return () => {
      if (trailObj) {
        trailObj.geometry.dispose()
        ;(trailObj.material as THREE.Material).dispose()
      }
    }
  }, [trailObj])

  // Cursor fades as the session goes idle (within the active window).
  const freshness = Math.max(0.25, 1 - (t - session.lastEventTs) / 300_000)

  if (!target) return null
  return (
    <>
      {trailObj && <primitive object={trailObj} />}
      <group ref={group}>
        <mesh>
          <octahedronGeometry args={[4.5]} />
          <meshBasicMaterial color={color} transparent opacity={0.9 * freshness} />
        </mesh>
        <mesh scale={[1, 2.2, 1]} position={[0, -4, 0]}>
          <octahedronGeometry args={[1.6]} />
          <meshBasicMaterial color={color} transparent opacity={0.5 * freshness} />
        </mesh>
      </group>
    </>
  )
}
