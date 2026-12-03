import type { ArchMap, ArchModule } from './types.js'

/**
 * Deterministic, LLM-free module grouping — the architecture map's floor.
 * The map is the primary view now, so it has to draw something the moment
 * the index is ready, long before (or entirely without) the opt-in `claude`
 * pass. Grouping is by directory: top-level folders become modules, a folder
 * holding an outsized share of the repo splits into its own subfolders, and
 * the long tail merges into "Misc".
 *
 * Pure: same file list in, identical map out. `source` is 'directories', so
 * the UI can tell a derived map from a generated one and offer to upgrade.
 */

/** A group bigger than this share of the repo is split one level deeper. */
const SPLIT_SHARE = 0.3
const MAX_DEPTH = 3
const MIN_GROUP = 3

export function directoryArchMap(filePaths: string[], maxModules = 12): ArchMap {
  const files = [...filePaths].sort()
  const groups = splitGroups(files, files.length)

  const ordered = [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)
  )
  const kept = ordered.length > maxModules ? ordered.slice(0, maxModules - 1) : ordered
  const spilled = ordered.slice(kept.length).flatMap(([, f]) => f)

  const taken = new Set<string>()
  const modules: ArchModule[] = kept
    .map(([prefix, members]) => {
      const id = uniqueId(slugify(prefix) || 'root', taken)
      taken.add(id)
      return {
        id,
        name: prefix === '' ? '(repo root)' : prefix.slice(0, 40),
        description: describe(prefix, members.length),
        paths: prefix === '' ? [] : [prefix],
        files: members,
        keyFiles: [],
      }
    })
    // Stable render order: shallowest first, then alphabetical.
    .sort((a, b) => depthOf(a.name) - depthOf(b.name) || (a.name < b.name ? -1 : 1))

  if (spilled.length > 0) {
    modules.push({
      id: uniqueId('misc', taken),
      name: 'Misc',
      description: 'The long tail of small folders, grouped so the diagram stays readable.',
      paths: [],
      files: spilled.sort(),
      keyFiles: [],
      synthesized: true,
    })
  }

  return {
    version: 1,
    generatedAt: new Date(0).toISOString(),
    source: 'directories',
    summary:
      'Grouped by directory — a structural sketch, not a reading of the code. ' +
      'Generate the architecture map to have modules named for what they do.',
    modules,
  }
}

/**
 * Iteratively break up any group holding more than `SPLIT_SHARE` of the repo
 * by pushing its prefix one segment deeper. Files sitting directly in a split
 * directory stay behind under the original prefix.
 */
function splitGroups(files: string[], total: number): Map<string, string[]> {
  let groups = regroup(files, 1)
  for (let depth = 2; depth <= MAX_DEPTH; depth++) {
    let changed = false
    const next = new Map<string, string[]>()
    for (const [prefix, members] of groups) {
      const deeper =
        members.length > total * SPLIT_SHARE && members.length >= MIN_GROUP * 2
          ? regroup(members, depth)
          : null
      if (deeper && deeper.size > 1) {
        changed = true
        for (const [p, m] of deeper) next.set(p, m)
      } else {
        next.set(prefix, members)
      }
    }
    groups = next
    if (!changed) break
  }
  return groups
}

/** Bucket paths by their first `depth` segments; shallower paths keep their own. */
function regroup(members: string[], depth: number): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const path of members) {
    const parts = path.split('/')
    const prefix = parts.length > depth ? parts.slice(0, depth).join('/') : parts.slice(0, -1).join('/')
    const list = out.get(prefix)
    if (list) list.push(path)
    else out.set(prefix, [path])
  }
  return out
}

function describe(prefix: string, count: number): string {
  const what = prefix === '' ? 'Files at the repository root' : `Everything under ${prefix}/`
  return `${what} — ${count} file${count === 1 ? '' : 's'}.`
}

function depthOf(name: string): number {
  return name === '(repo root)' ? 0 : name.split('/').length
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 28)}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}
