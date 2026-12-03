import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { RepoIndexer } from '../index/indexer.js'
import type { ArchMap, ArchStatus, CachedArch, RawArchMap } from './types.js'
import { buildDigest } from './digest.js'
import { buildPrompt } from './prompt.js'
import { resolveArch } from './resolve.js'
import { runClaudeCli, type RunOpts } from './generate.js'

/**
 * Owns the architecture-map lifecycle: cached raw claims on disk, single-flight
 * generation via the claude CLI, and resolution against the current index on
 * every read (so the map tracks file adds/deletes without regeneration).
 */
export class ArchManager {
  private cachePath: string
  private indexer: RepoIndexer
  private cached: CachedArch | null = null
  private generating: string | null = null // startedAt while in flight
  private lastError: string | null = null
  /** Wired by the CLI to broadcast status changes over the websocket. */
  onChange: ((status: ArchStatus) => void) | null = null

  constructor(opts: { cachePath: string; indexer: RepoIndexer }) {
    this.cachePath = opts.cachePath
    this.indexer = opts.indexer
    this.loadCache()
  }

  status(): ArchStatus {
    if (this.generating) return { state: 'generating', startedAt: this.generating }
    if (this.lastError) return { state: 'error', error: this.lastError }
    if (this.cached) {
      if (this.indexer.status !== 'ready') return { state: 'none' }
      return { state: 'ready', map: this.resolve(this.cached) }
    }
    return { state: 'none' }
  }

  /** Kick off generation unless one is already running. Returns current status. */
  generate(opts: { model?: string; force?: boolean } = {}): ArchStatus {
    if (this.generating) return this.status()
    if (this.cached && !opts.force) return this.status()
    if (this.indexer.status !== 'ready') {
      return { state: 'error', error: 'repo index is still building — try again in a moment' }
    }
    this.lastError = null
    this.generating = new Date().toISOString()
    void this.run(opts).finally(() => {
      this.generating = null
      this.onChange?.(this.status())
    })
    return this.status()
  }

  private async run(opts: { model?: string }): Promise<void> {
    try {
      const digest = buildDigest({
        rootName: basename(this.indexer.root),
        files: this.indexer.fileList('relevant'),
        outlineOf: (p) => this.indexer.outline(p)?.symbols ?? null,
        imports: this.indexer.imports(),
        readme: this.readRepoFile('README.md'),
        pkgDescription: this.readPkgDescription(),
      })
      const runOpts: RunOpts = opts.model ? { model: opts.model } : {}
      const result = await runClaudeCli(buildPrompt(digest), runOpts)
      const cached: CachedArch = {
        version: 1,
        generatedAt: new Date().toISOString(),
        source: 'claude-cli',
        ...(result.model !== undefined ? { model: result.model } : {}),
        raw: result.raw,
      }
      // Refuse maps that resolve to nothing real — better a clear error than an empty diagram.
      const map = this.resolve(cached)
      if (map.modules.filter((m) => !m.synthesized).length === 0) {
        throw new Error('model returned no modules matching real paths — try regenerating')
      }
      this.cached = cached
      mkdirSync(dirname(this.cachePath), { recursive: true })
      writeFileSync(this.cachePath, JSON.stringify(cached, null, 2))
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
    }
  }

  private resolve(cached: CachedArch): ArchMap {
    const filePaths = this.indexer.fileList('relevant').map((f) => f.path)
    return resolveArch(cached.raw, filePaths, {
      generatedAt: cached.generatedAt,
      source: cached.source,
      ...(cached.model !== undefined ? { model: cached.model } : {}),
    })
  }

  private loadCache(): void {
    try {
      if (!existsSync(this.cachePath)) return
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as CachedArch
      if (parsed?.version === 1 && parsed.raw && Array.isArray((parsed.raw as RawArchMap).modules)) {
        this.cached = parsed
      }
    } catch {
      this.cached = null // corrupt cache: regenerate on demand
    }
  }

  private readRepoFile(name: string): string | null {
    try {
      return readFileSync(join(this.indexer.root, name), 'utf8')
    } catch {
      return null
    }
  }

  private readPkgDescription(): string | null {
    try {
      const pkg = JSON.parse(readFileSync(join(this.indexer.root, 'package.json'), 'utf8')) as {
        description?: unknown
      }
      return typeof pkg.description === 'string' ? pkg.description : null
    } catch {
      return null
    }
  }
}
