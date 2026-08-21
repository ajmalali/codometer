import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import ignoreModule, { type Ignore } from 'ignore'
import { langForPath } from './lang.js'
import type { FileEntry } from './types.js'

// ignore ships CJS; under NodeNext its callable default needs unwrapping.
const ignore = ((ignoreModule as any).default ?? ignoreModule) as () => Ignore

/**
 * Never scanned, never listed, regardless of the UI's hidden-files toggle:
 * VCS internals, dependency trees, and build/cache output big enough to wedge
 * the indexer or drown the map.
 */
const HEAVY_PRUNE = new Set([
  '.git', 'node_modules', '.DS_Store', 'dist', 'build', '.next', '.turbo',
  'coverage', '__pycache__', '.venv', 'venv', '.cache', '.pytest_cache',
  '.mypy_cache', '.gradle', 'Pods',
])

/** Hard cap so a mistaken root (e.g. $HOME) can't wedge the indexer. */
const MAX_FILES = 50_000

interface IgnoreLayer {
  /** Directory the .gitignore lives in, '' for the repo root. */
  base: string
  ig: Ignore
}

/**
 * Git-style ignore matching for the whole repo: the root .gitignore,
 * .git/info/exclude, and every nested .gitignore discovered during the walk
 * (each one's patterns apply relative to its own directory, inner files
 * overriding outer ones — including `!` re-includes).
 */
export class RepoIgnore {
  private layers: IgnoreLayer[] = []

  constructor(private root: string) {
    const rootIg = ignore()
    for (const f of [join(root, '.gitignore'), join(root, '.git', 'info', 'exclude')]) {
      if (existsSync(f)) {
        try {
          rootIg.add(readFileSync(f, 'utf8'))
        } catch {
          /* unreadable ignore file: skip it */
        }
      }
    }
    this.layers.push({ base: '', ig: rootIg })
  }

  /** Register a directory's own .gitignore. Called top-down during the walk. */
  enterDir(relDir: string): void {
    const f = join(this.root, relDir, '.gitignore')
    if (!existsSync(f)) return
    try {
      this.layers.push({ base: relDir, ig: ignore().add(readFileSync(f, 'utf8')) })
    } catch {
      /* unreadable nested .gitignore: skip it */
    }
  }

  /** True when git ignore rules exclude this repo-relative posix path. */
  ignores(rel: string, isDir: boolean): boolean {
    let verdict = false
    for (const layer of this.layers) {
      let sub: string
      if (layer.base === '') sub = rel
      else if (rel.startsWith(layer.base + '/')) sub = rel.slice(layer.base.length + 1)
      else continue
      if (!sub) continue
      // Layers are ordered outer→inner; an inner match (either way) wins.
      const t = layer.ig.test(sub)
      const tDir = isDir ? layer.ig.test(sub + '/') : t
      if (t.ignored || tDir.ignored) verdict = true
      else if (t.unignored || tDir.unignored) verdict = false
    }
    return verdict
  }

  /** True when any path segment is in the always-pruned heavy set. */
  isHeavy(rel: string): boolean {
    return rel.split('/').some((s) => HEAVY_PRUNE.has(s))
  }
}

/**
 * Walk the repo tree. Heavy directories (.git, node_modules, build output)
 * are pruned outright; git-ignored directories are pruned too (their contents
 * are never listed). Everything else is listed, with git-ignored files and
 * dot-prefixed (hidden) entries flagged so the UI can filter them by default
 * and reveal them on toggle. Returns files sorted by path (posix,
 * repo-relative) — a deterministic input for the layout engine.
 */
export function scanTree(root: string, matcher: RepoIgnore = new RepoIgnore(root)): FileEntry[] {
  const out: FileEntry[] = []
  const walk = (relDir: string, inheritedHidden: boolean) => {
    if (out.length >= MAX_FILES) return
    let entries
    try {
      entries = readdirSync(join(root, relDir), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (HEAVY_PRUNE.has(e.name)) continue
      const rel = relDir ? `${relDir}/${e.name}` : e.name
      const hidden = inheritedHidden || e.name.startsWith('.')
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (matcher.ignores(rel, true)) continue
        matcher.enterDir(rel)
        walk(rel, hidden)
      } else if (e.isFile()) {
        const ignored = matcher.ignores(rel, false)
        let size = 0
        try {
          size = statSync(join(root, rel)).size
        } catch {
          continue
        }
        const entry: FileEntry = { path: rel, size, lang: langForPath(rel) }
        if (hidden) entry.hidden = true
        if (ignored) entry.ignored = true
        out.push(entry)
        if (out.length >= MAX_FILES) return
      }
    }
  }
  walk('', false)
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return out
}
