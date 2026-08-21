import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import ignoreModule, { type Ignore } from 'ignore'
import { langForPath } from './lang.js'
import type { FileEntry } from './types.js'

// ignore ships CJS; under NodeNext its callable default needs unwrapping.
const ignore = ((ignoreModule as any).default ?? ignoreModule) as () => Ignore

const ALWAYS_IGNORED = ['.git', 'node_modules', '.DS_Store', 'dist', 'build', '.next', '.turbo', 'coverage']

/** Hard cap so a mistaken root (e.g. $HOME) can't wedge the indexer. */
const MAX_FILES = 50_000

export function buildIgnore(root: string): Ignore {
  const ig = ignore()
  ig.add(ALWAYS_IGNORED.map((d) => `${d}/`))
  ig.add(ALWAYS_IGNORED)
  const gitignorePath = join(root, '.gitignore')
  if (existsSync(gitignorePath)) {
    try {
      ig.add(readFileSync(gitignorePath, 'utf8'))
    } catch {
      /* unreadable .gitignore: fall back to defaults */
    }
  }
  return ig
}

/**
 * Walk the repo tree respecting .gitignore, pruning ignored directories so we
 * never descend into node_modules and friends. Returns files sorted by path
 * (posix, repo-relative) — a deterministic input for the layout engine.
 */
export function scanTree(root: string, ig: Ignore = buildIgnore(root)): FileEntry[] {
  const out: FileEntry[] = []
  const walk = (relDir: string) => {
    if (out.length >= MAX_FILES) return
    let entries
    try {
      entries = readdirSync(join(root, relDir), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (ig.ignores(rel + '/') || ig.ignores(rel)) continue
        walk(rel)
      } else if (e.isFile()) {
        if (ig.ignores(rel)) continue
        let size = 0
        try {
          size = statSync(join(root, rel)).size
        } catch {
          continue
        }
        out.push({ path: rel, size, lang: langForPath(rel) })
        if (out.length >= MAX_FILES) return
      }
    }
  }
  walk('')
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return out
}
