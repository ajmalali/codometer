import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { LayoutNode } from '../../src/layout/treemap.js'
import type { SessionScene } from '../../src/replay/scene.js'
import { useStore } from './store.js'
import { categoryHex, sessionHex } from './colors.js'

/**
 * The 2.5D map (§8, squares revision): deterministic squarified-treemap base
 * layout, files as extruded blocks (height = size + churn, base color =
 * folder category), directories as flat rectangle outlines. Heat from the
 * replay scene tints and grows files; per-session cursors and trails carry
 * the live activity. All text/detail stays in flat DOM panels.
 */

const HALF = 500 // layout is 1000×1000; world is centered on the origin

function worldX(n: LayoutNode): number {
  return n.x + n.w / 2 - HALF
}
function worldZ(n: LayoutNode): number {
  return n.y + n.h / 2 - HALF
}
/** Size proxy for height math — the radius of a circle with the rect's area. */
function nodeR(n: LayoutNode): number {
  return Math.sqrt(n.w * n.h) / 2
}

function baseHeight(r: number): number {
  return 1.5 + r * 0.55
}
function churnHeight(r: number, touches: number): number {
  return baseHeight(r) + Math.min(3 * Math.log2(1 + touches), 4 + r)
}

export function MapCanvas() {
  const layout = useStore((s) => s.layout)
  const files = useMemo(() => layout.filter((n) => !n.isDir), [layout])
  const dirs = useMemo(() => layout.filter((n) => n.isDir), [layout])
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files])

  return (
    <Canvas
      dpr={[1, 2]}
      camera={{ position: [0, 640, 430], fov: 48, near: 1, far: 6000 }}
      onPointerMissed={() => useStore.getState().select(null)}
    >
      <color attach="background" args={['#0b0e14']} />
      <fog attach="fog" args={['#0b0e14', 1200, 3200]} />
      <ambientLight intensity={0.85} />
      <directionalLight position={[350, 700, 250]} intensity={1.1} />
      <Controls />
      <Ground />
      <DirOutlines dirs={dirs} />
      <FileMeshes files={files} />
      <SessionLayer byPath={byPath} />
    </Canvas>
  )
}

function Controls() {
  const { camera, gl } = useThree()
  const ref = useRef<OrbitControls | null>(null)
  const goal = useRef<{ target: THREE.Vector3; pos: THREE.Vector3 } | null>(null)
  const flyTo = useStore((s) => s.flyTo)

  useEffect(() => {
    const c = new OrbitControls(camera, gl.domElement)
    c.target.set(0, 0, 0)
    c.enableDamping = true
    c.dampingFactor = 0.12
    c.maxPolarAngle = 1.35
    c.minDistance = 60
    c.maxDistance = 2200
    // Any manual orbit/pan cancels an in-flight fly-to.
    c.addEventListener('start', () => {
      goal.current = null
    })
    ref.current = c
    return () => c.dispose()
  }, [camera, gl])

  // Fly-to: frame the node, keeping the current orbit direction.
  useEffect(() => {
    const c = ref.current
    if (!flyTo || !c) return
    const n = useStore.getState().layout.find((x) => x.path === flyTo.path)
    if (!n) return
    const target = new THREE.Vector3(worldX(n), 0, worldZ(n))
    const extent = Math.max(n.w, n.h, 24)
    const dist = Math.min(Math.max(extent * 1.5, 90), 1800)
    const offset = camera.position.clone().sub(c.target)
    if (offset.lengthSq() < 1) offset.set(0, 1, 0.7)
    offset.setLength(dist)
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

function Ground() {
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.3, 0]}>
      <planeGeometry args={[HALF * 2.6, HALF * 2.6]} />
      <meshBasicMaterial color="#101520" />
    </mesh>
  )
}

const OUTLINE_BASE = new THREE.Color(0x39445c)

/** All directory rectangles as one LineSegments draw call, category-tinted. */
function DirOutlines({ dirs }: { dirs: LayoutNode[] }) {
  const geometry = useMemo(() => {
    const pos = new Float32Array(dirs.length * 8 * 3)
    const col = new Float32Array(dirs.length * 8 * 3)
    const c = new THREE.Color()
    let o = 0
    for (const d of dirs) {
      const y = 0.25 + d.depth * 0.12
      const x0 = d.x - HALF
      const x1 = d.x + d.w - HALF
      const z0 = d.y - HALF
      const z1 = d.y + d.h - HALF
      const corners: [number, number][] = [
        [x0, z0],
        [x1, z0],
        [x1, z1],
        [x0, z1],
      ]
      c.setHex(categoryHex(d.category)).lerp(OUTLINE_BASE, d.hidden || d.ignored ? 0.75 : 0.45)
      for (let i = 0; i < 4; i++) {
        const [ax, az] = corners[i]!
        const [bx, bz] = corners[(i + 1) % 4]!
        pos[o] = ax
        pos[o + 1] = y
        pos[o + 2] = az
        pos[o + 3] = bx
        pos[o + 4] = y
        pos[o + 5] = bz
        for (let k = 0; k < 6; k += 3) {
          col[o + k] = c.r
          col[o + k + 1] = c.g
          col[o + k + 2] = c.b
        }
        o += 6
      }
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    g.setAttribute('color', new THREE.BufferAttribute(col, 3))
    return g
  }, [dirs])
  useEffect(() => () => geometry.dispose(), [geometry])
  const obj = useMemo(
    () =>
      new THREE.LineSegments(
        geometry,
        new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.6 })
      ),
    [geometry]
  )
  return <primitive object={obj} />
}

const BASE_COLOR = new THREE.Color(0x2b3345)
const tmpMatrix = new THREE.Matrix4()
const tmpColor = new THREE.Color()
const tmpHot = new THREE.Color()
const Y_AXIS_QUAT = new THREE.Quaternion()

/** Category-tinted base color, muted so replay heat still dominates. */
function baseColorInto(out: THREE.Color, f: LayoutNode): void {
  out.setHex(categoryHex(f.category)).lerp(BASE_COLOR, f.category === 'other' ? 0.8 : 0.45)
  if (f.hidden || f.ignored) out.lerp(BASE_COLOR, 0.6)
  // Slight per-file lightness variance so the base map has texture.
  let hash = 0
  for (let c = 0; c < f.path.length; c++) hash = (hash * 31 + f.path.charCodeAt(c)) >>> 0
  out.offsetHSL(0, 0, ((hash % 100) / 100 - 0.5) * 0.05)
}

function blockScale(n: LayoutNode, dim: number): number {
  return Math.max(dim - 1.2, Math.min(dim, 0.6))
}

function FileMeshes({ files }: { files: LayoutNode[] }) {
  const meshRef = useRef<THREE.InstancedMesh>(null)
  const heights = useRef<Float32Array>(new Float32Array(0))
  const wasHot = useRef<Set<number>>(new Set())
  const scene = useStore((s) => s.scene)
  const selected = useStore((s) => s.selected)

  // Static base: matrices + colors, once per layout.
  useLayoutEffect(() => {
    const mesh = meshRef.current
    if (!mesh) return
    heights.current = new Float32Array(files.length)
    wasHot.current = new Set()
    files.forEach((f, i) => {
      const h = baseHeight(nodeR(f))
      heights.current[i] = h
      tmpMatrix.compose(
        new THREE.Vector3(worldX(f), h / 2, worldZ(f)),
        Y_AXIS_QUAT,
        new THREE.Vector3(blockScale(f, f.w), h, blockScale(f, f.h))
      )
      mesh.setMatrixAt(i, tmpMatrix)
      baseColorInto(tmpColor, f)
      mesh.setColorAt(i, tmpColor)
    })
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    mesh.computeBoundingSphere()
  }, [files])

  // Replay-driven overlay: heat tint + churn height, applied on scene ticks.
  useEffect(() => {
    const mesh = meshRef.current
    if (!mesh || !scene || heights.current.length !== files.length) return
    const nowHot = new Set<number>()
    let matrixDirty = false
    files.forEach((f, i) => {
      const r = nodeR(f)
      const heat = scene.heat.get(f.path) ?? 0
      const touches = scene.touched.get(f.path) ?? 0
      const isSelected = selected === f.path

      const target = touches > 0 ? churnHeight(r, touches) : baseHeight(r)
      if (Math.abs(target - heights.current[i]!) > 0.05) {
        heights.current[i] = target
        tmpMatrix.compose(
          new THREE.Vector3(worldX(f), target / 2, worldZ(f)),
          Y_AXIS_QUAT,
          new THREE.Vector3(blockScale(f, f.w), target, blockScale(f, f.h))
        )
        mesh.setMatrixAt(i, tmpMatrix)
        matrixDirty = true
      }

      if (heat > 0.005 || isSelected) nowHot.add(i)
      else if (!wasHot.current.has(i)) return // stayed cold — no color write

      baseColorInto(tmpColor, f)
      if (heat > 0.005) {
        tmpHot.setHex(sessionHex(scene.hotSession.get(f.path) ?? null))
        tmpColor.lerp(tmpHot, 0.25 + 0.75 * Math.min(1, Math.pow(heat, 0.6)))
      }
      if (isSelected) tmpColor.offsetHSL(0, 0, 0.22)
      mesh.setColorAt(i, tmpColor)
    })
    wasHot.current = nowHot
    if (matrixDirty) mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
  }, [scene, files, selected])

  const onMove = (e: ThreeEvent<PointerEvent>) => {
    if (e.instanceId === undefined) return
    e.stopPropagation()
    const f = files[e.instanceId]
    if (f)
      useStore.getState().setHover({ path: f.path, x: e.nativeEvent.clientX, y: e.nativeEvent.clientY })
  }
  const onClick = (e: ThreeEvent<MouseEvent>) => {
    if (e.instanceId === undefined) return
    e.stopPropagation()
    const f = files[e.instanceId]
    if (f) useStore.getState().select(f.path)
  }

  return (
    <instancedMesh
      key={files.length}
      ref={meshRef}
      args={[undefined, undefined, files.length]}
      onPointerMove={onMove}
      onPointerOut={() => useStore.getState().setHover(null)}
      onClick={onClick}
    >
      <boxGeometry args={[1, 1, 1]} />
      <meshLambertMaterial />
    </instancedMesh>
  )
}

function SessionLayer({ byPath }: { byPath: Map<string, LayoutNode> }) {
  const scene = useStore((s) => s.scene)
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

function topOf(n: LayoutNode, touches: number): THREE.Vector3 {
  return new THREE.Vector3(worldX(n), churnHeight(nodeR(n), touches) + 2, worldZ(n))
}

function SessionMarker({
  session,
  byPath,
  t,
}: {
  session: SessionScene
  byPath: Map<string, LayoutNode>
  t: number
}) {
  const scene = useStore((s) => s.scene)
  const color = useMemo(() => sessionHex(session.sessionId), [session.sessionId])
  const group = useRef<THREE.Group>(null)
  const target = useMemo(() => {
    const n = session.cursorPath ? byPath.get(session.cursorPath) : undefined
    if (!n) return null
    return topOf(n, scene?.touched.get(n.path) ?? 0).add(new THREE.Vector3(0, 4, 0))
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
      if (n) pts.push(topOf(n, 0))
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
