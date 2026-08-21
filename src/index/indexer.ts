import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { join } from 'node:path'
import { buildIgnore, scanTree } from './scan.js'
import { extractOutline } from './outline.js'
import { extractImportSpecs, resolveImport, type ResolveContext } from './imports.js'
import { diffOutlines, summarizeDiff } from './astdiff.js'
import { computeLayout, type LayoutNode } from '../layout/pack.js'
import { langForPath } from './lang.js'
import type { FileEntry, FileOutline, ImportEdge, IndexSnapshot } from './types.js'

/** Files bigger than this get listed but not parsed. */
const MAX_PARSE_BYTES = 512 * 1024

/**
 * The deterministic repo index (§7): file tree, symbol outlines, import
 * graph, plus the layout derived from them. Builds once at startup, then
 * updates incrementally as file events arrive. All in-memory — it derives
 * entirely from the working tree and rebuilds in seconds, so persisting it
 * would only add cache-invalidation bugs.
 */
export class RepoIndexer {
  readonly root: string
  status: 'building' | 'ready' = 'building'
  private generatedAt: string | null = null

  private files = new Map<string, FileEntry>()
  private outlines = new Map<string, FileOutline>()
  private importsByFile = new Map<string, string[]>() // raw specs, resolved lazily
  private goModule: string | null = null
  private layoutCache: LayoutNode[] | null = null
  private importCache: ImportEdge[] | null = null

  constructor(root: string) {
    this.root = root
  }

  async build(): Promise<void> {
    this.status = 'building'
    const ig = buildIgnore(this.root)
    this.goModule = readGoModule(this.root)
    this.files = new Map(scanTree(this.root, ig).map((f) => [f.path, f]))
    for (const f of this.files.values()) {
      if (f.lang && f.size <= MAX_PARSE_BYTES) await this.parseFile(f.path)
    }
    this.invalidate()
    this.generatedAt = new Date().toISOString()
    this.status = 'ready'
  }

  /**
   * Apply one file change. Returns a human summary of outline-level changes
   * ("function `foo` added; …") or null when nothing outline-visible changed
   * — used to annotate file.edit events asynchronously (§5).
   */
  async update(path: string): Promise<string | null> {
    const rel = this.toRel(path)
    if (rel === null) return null
    const abs = join(this.root, rel)

    if (!existsSync(abs)) return this.remove(rel)

    let size: number
    try {
      size = statSync(abs).size
    } catch {
      return this.remove(rel)
    }
    this.files.set(rel, { path: rel, size, lang: langForPath(rel) })
    this.invalidate()

    const before = this.outlines.get(rel)?.symbols ?? []
    const parsed = await this.parseFile(rel)
    if (!parsed) return null
    const after = this.outlines.get(rel)?.symbols ?? []
    return summarizeDiff(diffOutlines(before, after))
  }

  private remove(rel: string): null {
    this.files.delete(rel)
    this.outlines.delete(rel)
    this.importsByFile.delete(rel)
    this.invalidate()
    return null
  }

  /** Parse outline + imports for one file. Returns false if skipped. */
  private async parseFile(rel: string): Promise<boolean> {
    const entry = this.files.get(rel)
    if (!entry?.lang || entry.size > MAX_PARSE_BYTES) return false
    let content: string
    try {
      content = readFileSync(join(this.root, rel), 'utf8')
    } catch {
      return false
    }
    if (content.slice(0, 8192).includes('\0')) return false // binary with a source extension

    const contentHash = createHash('sha256').update(content).digest('hex').slice(0, 16)
    if (this.outlines.get(rel)?.contentHash === contentHash) return true

    try {
      const symbols = await extractOutline(entry.lang, content)
      this.outlines.set(rel, { path: rel, lang: entry.lang, contentHash, symbols })
      this.importsByFile.set(rel, await extractImportSpecs(entry.lang, content))
      this.importCache = null
      return true
    } catch {
      // one unparseable file must never kill the index
      return false
    }
  }

  // ---- views -------------------------------------------------------------

  snapshot(): IndexSnapshot {
    let symbolCount = 0
    for (const o of this.outlines.values()) symbolCount += o.symbols.length
    const byLang: Record<string, number> = {}
    let bytesTotal = 0
    for (const f of this.files.values()) {
      bytesTotal += f.size
      if (f.lang) byLang[f.lang] = (byLang[f.lang] ?? 0) + 1
    }
    const imports = this.imports()
    return {
      status: this.status,
      root: this.root,
      generatedAt: this.generatedAt,
      fileCount: this.files.size,
      bytesTotal,
      byLang,
      outlinedFiles: this.outlines.size,
      symbolCount,
      importEdges: imports.length,
      resolvedImports: imports.filter((e) => e.to !== null).length,
    }
  }

  fileList(): FileEntry[] {
    return [...this.files.values()].sort((a, b) => (a.path < b.path ? -1 : 1))
  }

  outline(path: string): FileOutline | null {
    const rel = this.toRel(path)
    return rel !== null ? (this.outlines.get(rel) ?? null) : null
  }

  imports(): ImportEdge[] {
    if (!this.importCache) {
      const ctx: ResolveContext = {
        files: new Set(this.files.keys()),
        dirs: this.dirSet(),
        goModule: this.goModule,
      }
      const edges: ImportEdge[] = []
      for (const [from, specs] of [...this.importsByFile.entries()].sort()) {
        const lang = this.files.get(from)?.lang
        if (!lang) continue
        for (const spec of specs) edges.push(resolveImport(from, spec, lang, ctx))
      }
      this.importCache = edges
    }
    return this.importCache
  }

  layout(): LayoutNode[] {
    this.layoutCache ??= computeLayout(this.fileList())
    return this.layoutCache
  }

  // ---- internals ---------------------------------------------------------

  private invalidate(): void {
    this.layoutCache = null
    this.importCache = null
  }

  private dirSet(): Set<string> {
    const dirs = new Set<string>([''])
    for (const path of this.files.keys()) {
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

  /** Accepts absolute or repo-relative paths; returns posix repo-relative, or null if outside. */
  private toRel(path: string): string | null {
    const rel = isAbsolute(path) ? relative(this.root, path) : path
    if (!rel || rel.startsWith('..')) return null
    return rel.split(sep).join('/')
  }
}

function readGoModule(root: string): string | null {
  try {
    const m = readFileSync(join(root, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)
    return m?.[1] ?? null
  } catch {
    return null
  }
}
