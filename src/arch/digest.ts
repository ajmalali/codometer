import type { FileEntry, ImportEdge, SymbolInfo } from '../index/types.js'
import { aggregateDeps } from '../deps/aggregate.js'

/**
 * The repo digest handed to the LLM for the architecture pass: file tree,
 * per-file top symbols, dir→dir import weights, README/package head. Pure
 * function of the index — same index, same digest, so a re-run with an
 * unchanged repo sends an identical prompt.
 */

export interface DigestInput {
  rootName: string
  files: FileEntry[]
  outlineOf: (path: string) => SymbolInfo[] | null
  imports: ImportEdge[]
  readme?: string | null
  pkgDescription?: string | null
}

/** Above this many files, individual file lines give way to dir summaries. */
const MAX_FILE_LINES = 1200
const MAX_SYMBOLS_PER_FILE = 6
const MAX_IMPORT_LINES = 80
const MAX_README_CHARS = 4000

export function buildDigest(input: DigestInput): string {
  const { files } = input
  const out: string[] = []
  const byLang = new Map<string, number>()
  for (const f of files) if (f.lang) byLang.set(f.lang, (byLang.get(f.lang) ?? 0) + 1)
  const langs = [...byLang.entries()].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l}:${n}`)

  out.push(`# Repository: ${input.rootName}`)
  out.push(`${files.length} files (${langs.join(', ') || 'no parsed languages'})`)
  if (input.pkgDescription) out.push(`Description: ${input.pkgDescription}`)
  out.push('')

  if (input.readme) {
    out.push('## README (head)')
    out.push(truncate(input.readme, MAX_README_CHARS))
    out.push('')
  }

  out.push('## Directories (path — file count)')
  for (const [dir, count] of dirCounts(files)) out.push(`${dir || '(root)'} — ${count}`)
  out.push('')

  if (files.length <= MAX_FILE_LINES) {
    out.push('## Files (path (lang, size) — top symbols)')
    for (const f of files) out.push(fileLine(f, input.outlineOf))
  } else {
    out.push(`## Files — ${files.length} total; per-file detail omitted for size, use the directory list`)
  }
  out.push('')

  const depLines = importSummary(input.imports, files)
  if (depLines.length > 0) {
    out.push('## Internal imports, aggregated to top-two path levels (from → to — edge count)')
    out.push(...depLines)
  }
  return out.join('\n')
}

function fileLine(f: FileEntry, outlineOf: DigestInput['outlineOf']): string {
  const kb = f.size >= 1024 ? `${Math.round(f.size / 1024)}KB` : `${f.size}B`
  const meta = f.lang ? `${f.lang}, ${kb}` : kb
  const syms = f.lang ? (outlineOf(f.path) ?? []) : []
  const names = syms
    .filter((s) => s.container === null)
    .slice(0, MAX_SYMBOLS_PER_FILE)
    .map((s) => s.name)
  return names.length > 0 ? `${f.path} (${meta}) — ${names.join(', ')}` : `${f.path} (${meta})`
}

/** All ancestor dirs of the file list with their recursive file counts, path-sorted. */
function dirCounts(files: FileEntry[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const f of files) {
    let dir = parentOf(f.path)
    for (;;) {
      counts.set(dir, (counts.get(dir) ?? 0) + 1)
      if (dir === '') break
      dir = parentOf(dir)
    }
  }
  return [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

/** Dir→dir import weights at depth ≤ 2 — connectivity signal for grouping. */
function importSummary(imports: ImportEdge[], files: FileEntry[]): string[] {
  const frontier = new Map<string, string>()
  for (const f of files) {
    const parts = f.path.split('/')
    frontier.set(f.path, parts.length <= 2 ? f.path : parts.slice(0, 2).join('/'))
  }
  // Go package imports resolve to directories — map those to the same frontier.
  for (const e of imports) {
    if (e.to !== null && !e.external && !frontier.has(e.to)) {
      const parts = e.to.split('/')
      frontier.set(e.to, parts.slice(0, 2).join('/'))
    }
  }
  return aggregateDeps(imports, frontier, MAX_IMPORT_LINES).map(
    (e) => `${e.a} → ${e.b} — ${e.weight}`
  )
}

function parentOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i === -1 ? '' : path.slice(0, i)
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}\n[…truncated]`
}
