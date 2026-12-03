import type { ArchMap, ArchModule, RawArchMap, RawArchModule } from './types.js'

/**
 * Deterministic validation + repair of the LLM's raw claims against the real
 * file list. The LLM proposes; this module disposes: invented paths are
 * dropped, every file resolves to exactly one module (deepest claim wins,
 * file claims beat directory claims, earlier modules beat later on ties),
 * and whatever is left unclaimed lands in a synthesized "Misc" bucket. Pure —
 * re-resolving the same raw map against the same file list is a no-op.
 */

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const MAX_MODULES = 16

export interface ResolveMeta {
  generatedAt: string
  source: string
  model?: string
}

export function resolveArch(raw: RawArchMap, filePaths: string[], meta: ResolveMeta): ArchMap {
  const fileSet = new Set(filePaths)
  const dirSet = dirsOf(filePaths)
  const modules = sanitizeModules(raw.modules, fileSet, dirSet)

  const fileClaims = new Map<string, number>()
  const dirClaims = new Map<string, number>()
  modules.forEach((m, i) => {
    for (const p of m.paths) {
      const claims = fileSet.has(p) ? fileClaims : dirClaims
      if (!claims.has(p)) claims.set(p, i)
    }
  })

  const memberFiles: string[][] = modules.map(() => [])
  const unclaimed: string[] = []
  for (const path of [...filePaths].sort()) {
    const owner = resolveOwner(path, fileClaims, dirClaims)
    if (owner === null) unclaimed.push(path)
    else memberFiles[owner]!.push(path)
  }

  const out: ArchModule[] = []
  modules.forEach((m, i) => {
    const files = memberFiles[i]!
    if (files.length === 0) return
    const fileSetOfModule = new Set(files)
    out.push({
      id: m.id,
      name: m.name,
      description: m.description,
      paths: m.paths,
      files,
      keyFiles: (m.keyFiles ?? []).filter((k) => fileSetOfModule.has(k.path)).slice(0, 8),
    })
  })

  if (unclaimed.length > 0) {
    const id = uniqueId('misc', new Set(out.map((m) => m.id)))
    out.push({
      id,
      name: 'Misc',
      description: 'Files not claimed by any module — config, scratch, and stray files.',
      paths: [],
      files: unclaimed,
      keyFiles: [],
      synthesized: true,
    })
  }

  return {
    version: 1,
    generatedAt: meta.generatedAt,
    source: meta.source,
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 2000) : '',
    modules: out,
  }
}

/**
 * path → moduleId frontier for `aggregateDeps`. Covers every member file plus
 * every ancestor directory (Go package imports resolve to directories); a dir
 * is attributed to the module owning most of its files, ties broken by module
 * order, so the result is deterministic.
 */
export function archFrontier(map: ArchMap): Map<string, string> {
  const frontier = new Map<string, string>()
  const order = new Map(map.modules.map((m, i) => [m.id, i] as const))
  const dirCounts = new Map<string, Map<string, number>>()
  for (const m of map.modules) {
    for (const f of m.files) {
      frontier.set(f, m.id)
      let i = f.lastIndexOf('/')
      let dir = i === -1 ? '' : f.slice(0, i)
      for (;;) {
        let c = dirCounts.get(dir)
        if (!c) dirCounts.set(dir, (c = new Map()))
        c.set(m.id, (c.get(m.id) ?? 0) + 1)
        if (dir === '') break
        i = dir.lastIndexOf('/')
        dir = i === -1 ? '' : dir.slice(0, i)
      }
    }
  }
  for (const [dir, c] of dirCounts) {
    let best: string | null = null
    let bestN = -1
    for (const [id, n] of c) {
      if (n > bestN || (n === bestN && order.get(id)! < order.get(best!)!)) {
        best = id
        bestN = n
      }
    }
    if (best !== null) frontier.set(dir, best)
  }
  return frontier
}

/** Deepest claim wins; file claims only match exactly. */
function resolveOwner(
  path: string,
  fileClaims: ReadonlyMap<string, number>,
  dirClaims: ReadonlyMap<string, number>
): number | null {
  const exact = fileClaims.get(path)
  if (exact !== undefined) return exact
  let dir = path
  for (;;) {
    const i = dir.lastIndexOf('/')
    if (i === -1) return dirClaims.get('') ?? null
    dir = dir.slice(0, i)
    const owner = dirClaims.get(dir)
    if (owner !== undefined) return owner
  }
}

function sanitizeModules(
  rawModules: unknown,
  fileSet: ReadonlySet<string>,
  dirSet: ReadonlySet<string>
): RawArchModule[] {
  if (!Array.isArray(rawModules)) return []
  const seen = new Set<string>()
  const out: RawArchModule[] = []
  for (const m of rawModules) {
    if (out.length >= MAX_MODULES) break
    if (typeof m !== 'object' || m === null) continue
    const mod = m as Record<string, unknown>
    if (typeof mod.name !== 'string' || typeof mod.description !== 'string') continue
    if (!Array.isArray(mod.paths)) continue
    const id = uniqueId(slugify(typeof mod.id === 'string' ? mod.id : mod.name), seen)
    seen.add(id)
    const paths = [...new Set(mod.paths)]
      .filter((p): p is string => typeof p === 'string')
      .map(normalizePath)
      .filter((p) => fileSet.has(p) || dirSet.has(p))
    if (paths.length === 0) continue
    const keyFiles = Array.isArray(mod.keyFiles)
      ? mod.keyFiles.flatMap((k) => {
          if (typeof k !== 'object' || k === null) return []
          const kf = k as Record<string, unknown>
          return typeof kf.path === 'string' && typeof kf.role === 'string'
            ? [{ path: normalizePath(kf.path), role: kf.role.slice(0, 120) }]
            : []
        })
      : []
    out.push({
      id,
      name: mod.name.slice(0, 40),
      description: mod.description.slice(0, 400),
      paths,
      keyFiles,
    })
  }
  return out
}

function dirsOf(filePaths: string[]): Set<string> {
  const dirs = new Set<string>([''])
  for (const path of filePaths) {
    let i = path.lastIndexOf('/')
    let dir = i === -1 ? '' : path.slice(0, i)
    while (dir && !dirs.has(dir)) {
      dirs.add(dir)
      i = dir.lastIndexOf('/')
      dir = i === -1 ? '' : dir.slice(0, i)
    }
  }
  return dirs
}

function normalizePath(p: string): string {
  return p.replace(/^\.\//, '').replace(/\/+$/, '')
}

function slugify(s: string): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return ID_RE.test(slug) ? slug : 'module'
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 28)}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * Narrow (or widen) a resolved map to exactly the files being drawn. The
 * server resolves against the relevant-scope file list, but the map may be
 * rendered with hidden and git-ignored files shown, or a beat behind an
 * index update. Out-of-scope files drop out; in-scope files no module claims
 * join the catch-all rather than vanishing from the map — the flight
 * recorder needs a block for every path an agent can touch.
 */
export function scopeArchMap(map: ArchMap, allowed: readonly string[]): ArchMap {
  const want = new Set(allowed)
  const claimed = new Set<string>()
  const modules: ArchModule[] = []
  for (const m of map.modules) {
    const files = m.files.filter((f) => want.has(f))
    if (files.length === 0) continue
    for (const f of files) claimed.add(f)
    modules.push({ ...m, files, keyFiles: m.keyFiles.filter((k) => want.has(k.path)) })
  }

  const leftovers = [...want].filter((f) => !claimed.has(f)).sort()
  if (leftovers.length > 0) {
    const existing = modules.findIndex((m) => m.synthesized)
    if (existing === -1) {
      modules.push({
        id: uniqueId('misc', new Set(modules.map((m) => m.id))),
        name: 'Misc',
        description: 'Files not claimed by any module — config, scratch, and stray files.',
        paths: [],
        files: leftovers,
        keyFiles: [],
        synthesized: true,
      })
    } else {
      const m = modules[existing]!
      modules[existing] = { ...m, files: [...m.files, ...leftovers].sort() }
    }
  }
  return { ...map, modules }
}
