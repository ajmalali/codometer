import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { LayoutNode } from '../../src/layout/pack.js'
import type { SessionScene } from '../../src/replay/scene.js'
import { useStore } from './store.js'
import { sessionHex } from './colors.js'

/**
 * The 2.5D map (§8): deterministic circle-pack base layout, files as extruded
 * discs (height = size + churn), directories as flat outlines. Heat from the
 * replay scene tints and grows files; per-session cursors and trails carry
 * the live activity. All text/detail stays in flat DOM panels.
 */

const HALF = 500 // layout is 1000×1000; world is centered on the origin

function worldX(n: LayoutNode): number {
  return n.x - HALF
}
function worldZ(n: LayoutNode): number {
  return n.y - HALF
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
  useEffect(() => {
    const c = new OrbitControls(camera, gl.domElement)
    c.target.set(0, 0, 0)
    c.enableDamping = true
    c.dampingFactor = 0.12
    c.maxPolarAngle = 1.35
    c.minDistance = 60
    c.maxDistance = 2200
    ref.current = c
    return () => c.dispose()
  }, [camera, gl])
  useFrame(() => ref.current?.update())
  return null
}

function Ground() {
  return (
    <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.3, 0]}>
      <circleGeometry args={[HALF * 1.6, 96]} />
      <meshBasicMaterial color="#101520" />
    </mesh>
  )
}

/** All directory circles as one LineSegments draw call. */
function DirOutlines({ dirs }: { dirs: LayoutNode[] }) {
  const geometry = useMemo(() => {
    const SEG = 48
    const pos = new Float32Array(dirs.length * SEG * 2 * 3)
    let o = 0
    for (const d of dirs) {
      const y = 0.25 + d.depth * 0.12
      for (let i = 0; i < SEG; i++) {
        const a0 = (i / SEG) * Math.PI * 2
        const a1 = ((i + 1) / SEG) * Math.PI * 2
        pos[o++] = worldX(d) + Math.cos(a0) * d.r
        pos[o++] = y
        pos[o++] = worldZ(d) + Math.sin(a0) * d.r
        pos[o++] = worldX(d) + Math.cos(a1) * d.r
        pos[o++] = y
        pos[o++] = worldZ(d) + Math.sin(a1) * d.r
      }
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    return g
  }, [dirs])
  useEffect(() => () => geometry.dispose(), [geometry])
  const obj = useMemo(
    () =>
      new THREE.LineSegments(
        geometry,
        new THREE.LineBasicMaterial({ color: 0x39445c, transparent: true, opacity: 0.55 })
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
      const h = baseHeight(f.r)
      heights.current[i] = h
      tmpMatrix.compose(
        new THREE.Vector3(worldX(f), h / 2, worldZ(f)),
        Y_AXIS_QUAT,
        new THREE.Vector3(f.r * 0.88, h, f.r * 0.88)
      )
      mesh.setMatrixAt(i, tmpMatrix)
      // Slight per-file lightness variance so the base map has texture.
      let hash = 0
      for (let c = 0; c < f.path.length; c++) hash = (hash * 31 + f.path.charCodeAt(c)) >>> 0
      tmpColor.copy(BASE_COLOR).offsetHSL(0, 0, ((hash % 100) / 100 - 0.5) * 0.06)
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
      const heat = scene.heat.get(f.path) ?? 0
      const touches = scene.touched.get(f.path) ?? 0
      const isSelected = selected === f.path

      const target = touches > 0 ? churnHeight(f.r, touches) : baseHeight(f.r)
      if (Math.abs(target - heights.current[i]!) > 0.05) {
        heights.current[i] = target
        tmpMatrix.compose(
          new THREE.Vector3(worldX(f), target / 2, worldZ(f)),
          Y_AXIS_QUAT,
          new THREE.Vector3(f.r * 0.88, target, f.r * 0.88)
        )
        mesh.setMatrixAt(i, tmpMatrix)
        matrixDirty = true
      }

      if (heat > 0.005 || isSelected) nowHot.add(i)
      else if (!wasHot.current.has(i)) return // stayed cold — no color write

      let hash = 0
      for (let c = 0; c < f.path.length; c++) hash = (hash * 31 + f.path.charCodeAt(c)) >>> 0
      tmpColor.copy(BASE_COLOR).offsetHSL(0, 0, ((hash % 100) / 100 - 0.5) * 0.06)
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
      <cylinderGeometry args={[1, 1, 1, 20]} />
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
  return new THREE.Vector3(worldX(n), churnHeight(n.r, touches) + 2, worldZ(n))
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
