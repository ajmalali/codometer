import { create } from 'zustand'
import type { AgentEvent } from '../../src/types.js'
import type { CallEdge, ImportEdge } from '../../src/index/types.js'
import type { LayoutNode } from '../../src/layout/treemap.js'
import type { DepsMode } from '../../src/deps/aggregate.js'
import type { ArchStatus } from '../../src/arch/types.js'
import { computeArchLayout, type ArchLayout } from '../../src/layout/arch-layout.js'
import { directoryArchMap } from '../../src/arch/fallback.js'
import { scopeArchMap } from '../../src/arch/resolve.js'
import { computeScene, type Scene } from '../../src/replay/scene.js'
import { centralityFromImports, type Analytics } from '../../src/analytics/analytics.js'

export interface Meta {
  repoRoot: string
  repoId: string
  isGit: boolean
  adapters: string[]
  counts: { total: number; byKind: Record<string, number>; sessions: number }
}

export type WsState = 'connecting' | 'live' | 'closed'

interface State {
  meta: Meta | null
  /** Active layout — relevant files only, or everything when showHidden. */
  layout: LayoutNode[]
  layoutStatus: 'loading' | 'building' | 'ready'
  /** Show hidden (dot) and git-ignored files on the map and in the tree. */
  showHidden: boolean
  /** Camera fly-to request; nonce lets the same path re-trigger. */
  flyTo: { path: string; nonce: number } | null
  /** Sorted ascending by (ts, id) — the replay core's contract. */
  events: AgentEvent[]
  scene: Scene | null
  analytics: Analytics | null
  /** Import-centrality review weights; null until the index is ready. */
  centrality: Map<string, number> | null
  /** Raw file→file import edges; null until the index is ready. */
  imports: ImportEdge[] | null
  /** Dependency-overlay level: 'auto' follows zoom, numbers/files pin it. */
  depsMode: DepsMode
  /** Heuristic call edges for the selected file; null until fetched. */
  calls: { path: string; out: CallEdge[]; in: CallEdge[] } | null
  fileCount: number
  /** Live: playhead pinned to now. Scrub: playhead frozen at scrubT. */
  live: boolean
  scrubT: number
  wsState: WsState
  selected: string | null
  hover: { path: string; x: number; y: number } | null
  /** Zoomed timeline domain; null = fit all events. */
  domain: [number, number] | null
  /** Architecture-map status from /api/arch; null until first fetched. */
  arch: ArchStatus | null
  /**
   * The base map: modules as boundaries, files as shaped blocks inside them.
   * Derived from (arch map or directory fallback, layout, imports) — rebuilt
   * whenever any of the three lands. Null only before the index is ready.
   */
  archLayout: ArchLayout | null
  /** Module highlighted on the map (boundary + edge emphasis). */
  selectedModule: string | null

  setScene: (s: Scene) => void
  setAnalytics: (a: Analytics) => void
  select: (path: string | null) => void
  setHover: (h: State['hover']) => void
  setScrub: (t: number) => void
  goLive: () => void
  setDomain: (d: [number, number] | null) => void
  toggleHidden: () => void
  requestFly: (path: string) => void
  setDepsMode: (m: DepsMode) => void
  selectModule: (id: string | null) => void
  generateArch: (force?: boolean) => void
}

/** Per-scope layout cache — 'all' is fetched lazily on first toggle. */
const layoutCache = new Map<'relevant' | 'all', LayoutNode[]>()
let flyNonce = 0

export const useStore = create<State>((set, get) => ({
  meta: null,
  layout: [],
  layoutStatus: 'loading',
  showHidden: false,
  flyTo: null,
  events: [],
  scene: null,
  analytics: null,
  centrality: null,
  imports: null,
  depsMode: 'auto',
  calls: null,
  fileCount: 0,
  live: true,
  scrubT: 0,
  wsState: 'connecting',
  selected: null,
  hover: null,
  domain: null,
  arch: null,
  archLayout: null,
  selectedModule: null,

  setScene: (scene) => set({ scene }),
  setAnalytics: (analytics) => set({ analytics }),
  select: (selected) => {
    const moduleOf = get().archLayout?.files.find((f) => f.path === selected)
    set({ selected, calls: null, ...(moduleOf ? { selectedModule: moduleOf.moduleId } : {}) })
    if (selected) void loadCalls(selected)
  },
  setHover: (hover) => set({ hover }),
  setScrub: (t) => {
    const { meta, events } = get()
    // Recompute synchronously so dragging the playhead feels immediate.
    const scene = meta ? computeScene(events, t, { repoRoot: meta.repoRoot }) : null
    set({ live: false, scrubT: t, ...(scene ? { scene } : {}) })
  },
  goLive: () => set({ live: true }),
  setDomain: (domain) => set({ domain }),
  toggleHidden: () => {
    const showHidden = !get().showHidden
    const scope = showHidden ? 'all' : 'relevant'
    set({ showHidden })
    const cached = layoutCache.get(scope)
    if (cached) {
      set({ layout: cached })
      rebuildArchLayout()
    } else void fetchLayout(scope)
  },
  requestFly: (path) => set({ flyTo: { path, nonce: ++flyNonce } }),
  setDepsMode: (depsMode) => set({ depsMode }),
  selectModule: (selectedModule) => set({ selectedModule }),
  generateArch: (force = false) => {
    void (async () => {
      try {
        const status: ArchStatus = await (
          await fetch('/api/arch/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force }),
          })
        ).json()
        useStore.setState({ arch: status })
        rebuildArchLayout()
        // The websocket broadcasts completion; poll as a fallback.
        while (useStore.getState().arch?.state === 'generating') {
          await new Promise((r) => setTimeout(r, 3000))
          await fetchArch()
        }
      } catch {
        useStore.setState({ arch: { state: 'error', error: 'server unreachable' } })
      }
    })()
  },
}))

/**
 * Rebuild the base map from whatever is currently known. The architecture
 * pass is optional: until it runs, modules come from the deterministic
 * directory grouping, so the map draws the moment the index lands and simply
 * gets better names once the pass completes. Cheap enough to call on every
 * input change.
 */
export function rebuildArchLayout(): void {
  const { layout, imports, arch } = useStore.getState()
  const files = layout.filter((n) => !n.isDir)
  if (files.length === 0) return
  const paths = files.map((f) => f.path)
  const map =
    arch?.state === 'ready' ? scopeArchMap(arch.map, paths) : directoryArchMap(paths)
  const sizes = new Map(files.map((f) => [f.path, f.size ?? 0]))
  useStore.setState({ archLayout: computeArchLayout(map, imports ?? [], sizes) })
}

export function playheadT(s: Pick<State, 'live' | 'scrubT'>): number {
  return s.live ? Date.now() : s.scrubT
}

/** Insert a live event preserving (ts, id) order (WS events are near-sorted). */
function insertSorted(events: AgentEvent[], e: AgentEvent): AgentEvent[] {
  const out = events.slice()
  let i = out.length
  while (i > 0) {
    const prev = out[i - 1]!
    if (prev.ts < e.ts || (prev.ts === e.ts && prev.id <= e.id)) break
    i--
  }
  out.splice(i, 0, e)
  return out
}

export async function boot(): Promise<void> {
  const meta: Meta = await (await fetch('/api/meta')).json()
  useStore.setState({ meta })

  // Page through the backlog.
  const events: AgentEvent[] = []
  let after: string | null = null
  for (;;) {
    const q = after ? `?limit=5000&after=${after}` : '?limit=5000'
    const res: { events: AgentEvent[] } = await (await fetch('/api/events' + q)).json()
    if (!res.events.length) break
    events.push(...res.events)
    after = res.events[res.events.length - 1]!.id
    if (res.events.length < 5000) break
  }
  useStore.setState({ events })

  connectWs()
  void fetchLayout('relevant')
  void fetchArch()
}

async function fetchArch(): Promise<void> {
  try {
    const status: ArchStatus = await (await fetch('/api/arch')).json()
    useStore.setState({ arch: status })
    rebuildArchLayout()
  } catch {
    // server briefly unavailable — the arch view shows its empty state
  }
}

/** Poll until the index is ready, then cache and (if current scope) apply. */
async function fetchLayout(scope: 'relevant' | 'all'): Promise<void> {
  for (;;) {
    try {
      const res: { status: 'building' | 'ready'; nodes: LayoutNode[] } = await (
        await fetch(`/api/layout?scope=${scope}`)
      ).json()
      if (res.status === 'ready' && res.nodes.length) {
        layoutCache.set(scope, res.nodes)
        const wantScope = useStore.getState().showHidden ? 'all' : 'relevant'
        if (wantScope === scope) {
          useStore.setState({ layout: res.nodes, layoutStatus: 'ready' })
          rebuildArchLayout()
        }
        if (scope === 'relevant') void loadCentrality(res.nodes)
        return
      }
      useStore.setState({ layoutStatus: 'building' })
    } catch {
      // server briefly unavailable — keep polling
    }
    await new Promise((r) => setTimeout(r, 1200))
  }
}

/** Blast-radius weighting: the same pure helper the server uses. */
async function loadCentrality(nodes: LayoutNode[]): Promise<void> {
  try {
    const res: { imports: ImportEdge[] } = await (await fetch('/api/index/imports')).json()
    const files = nodes.filter((n) => !n.isDir).map((n) => n.path)
    useStore.setState({
      centrality: centralityFromImports(res.imports, files),
      imports: res.imports,
      fileCount: files.length,
    })
    rebuildArchLayout()
  } catch {
    // analytics degrade to unweighted blast radius
  }
}

/** Fetch the selected file's heuristic call edges (out + in). */
async function loadCalls(path: string): Promise<void> {
  try {
    const res: { out: CallEdge[]; in: CallEdge[] } = await (
      await fetch(`/api/index/calls?path=${encodeURIComponent(path)}`)
    ).json()
    // Only apply if this file is still the selection.
    if (useStore.getState().selected === path) useStore.setState({ calls: { path, ...res } })
  } catch {
    // index not ready — the panel just omits the calls section
  }
}

function connectWs(): void {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(`${proto}://${location.host}/ws`)
  ws.onopen = () => useStore.setState({ wsState: 'live' })
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data) as { type: string; event: AgentEvent; status?: ArchStatus }
    const { type, event } = msg
    const st = useStore.getState()
    if (type === 'arch.update' && msg.status) {
      useStore.setState({ arch: msg.status })
      rebuildArchLayout()
    } else if (type === 'event') {
      useStore.setState({ events: insertSorted(st.events, event) })
    } else if (type === 'event.update') {
      const i = st.events.findIndex((e) => e.id === event.id)
      if (i !== -1) {
        const events = st.events.slice()
        events[i] = event
        useStore.setState({ events })
      }
    }
  }
  ws.onclose = () => {
    useStore.setState({ wsState: 'closed' })
    setTimeout(connectWs, 2000)
  }
}
