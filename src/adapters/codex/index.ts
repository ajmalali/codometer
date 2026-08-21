import { watch, type FSWatcher } from 'chokidar'
import { createReadStream, existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { DraftEvent } from '../../types.js'
import type { Adapter } from '../types.js'
import { CodexFileParser } from './parse.js'

/**
 * Tails Codex CLI rollouts in $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl.
 * Same offset-tail mechanics as the Claude adapter; the per-file parser is
 * stateful (session_meta decides repo relevance, turn_context carries the
 * model), so parser instances persist from backfill into the live tail.
 *
 * Rollouts older than 7 days may be zstd-compressed to .jsonl.zst by Codex's
 * maintenance job — those are skipped (live sessions are never compressed).
 */
export class CodexAdapter implements Adapter {
  id = 'codex-rollouts'
  private dir: string
  private repoRoot: string
  private repoId: string
  private parsers = new Map<string, CodexFileParser>()
  private offsets = new Map<string, number>()
  private remainders = new Map<string, string>()
  private watcher: FSWatcher | null = null

  constructor(repoRoot: string, repoId: string, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
    this.dir = join(codexHome, 'sessions')
    this.repoRoot = repoRoot
    this.repoId = repoId
  }

  get sessionsDir(): string {
    return this.dir
  }

  async detect(): Promise<boolean> {
    return existsSync(this.dir)
  }

  private parserFor(file: string): CodexFileParser {
    let p = this.parsers.get(file)
    if (!p) {
      p = new CodexFileParser({
        repoId: this.repoId,
        repoRoot: this.repoRoot,
        fileKey: basename(file, '.jsonl'),
      })
      this.parsers.set(file, p)
    }
    return p
  }

  private async rolloutFiles(): Promise<string[]> {
    const names = await readdir(this.dir, { recursive: true })
    return names
      .filter((n) => basename(n).startsWith('rollout-') && n.endsWith('.jsonl'))
      .sort()
      .map((n) => join(this.dir, n))
  }

  async *backfill(): AsyncIterable<DraftEvent> {
    if (!existsSync(this.dir)) return
    for (const file of await this.rolloutFiles()) {
      const parser = this.parserFor(file)
      const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
      for await (const line of rl) {
        if (!line.trim()) continue
        for (const e of parser.parseLine(line)) yield e
        if (parser.rejected) break // wrong repo / old format: skip the rest of the file
      }
      rl.close()
      this.offsets.set(file, (await stat(file)).size)
    }
  }

  subscribe(onEvent: (e: DraftEvent) => void): () => void {
    // sessions/YYYY/MM/DD/ is a small tree; chokidar is fine here (the EMFILE
    // hazard is only repo-sized trees).
    this.watcher = watch(this.dir, { ignoreInitial: false, depth: 4 })
    const onFile = (path: string) => {
      if (!basename(path).startsWith('rollout-') || !path.endsWith('.jsonl')) return
      void this.drain(path, onEvent)
    }
    this.watcher.on('add', onFile)
    this.watcher.on('change', onFile)
    return () => {
      void this.watcher?.close()
      this.watcher = null
    }
  }

  private draining = new Set<string>()

  private async drain(file: string, onEvent: (e: DraftEvent) => void): Promise<void> {
    if (this.draining.has(file)) return
    this.draining.add(file)
    try {
      const parser = this.parserFor(file)
      if (parser.rejected) return
      const size = (await stat(file)).size
      let offset = this.offsets.get(file) ?? 0
      if (size < offset) {
        // Rewritten (e.g. maintenance materialized it): re-read with fresh
        // parser state — uniq keys dedupe everything already stored.
        offset = 0
        this.remainders.delete(file)
        this.parsers.delete(file)
        return this.drain2(this.parserFor(file), file, onEvent, 0, size)
      }
      if (size === offset) return
      await this.drain2(parser, file, onEvent, offset, size)
    } catch {
      // File may have vanished mid-read; the next change event retries.
    } finally {
      this.draining.delete(file)
    }
  }

  private async drain2(
    parser: CodexFileParser,
    file: string,
    onEvent: (e: DraftEvent) => void,
    offset: number,
    size: number
  ): Promise<void> {
    const fh = await open(file, 'r')
    try {
      const buf = Buffer.alloc(size - offset)
      await fh.read(buf, 0, buf.length, offset)
      this.offsets.set(file, size)
      const text = (this.remainders.get(file) ?? '') + buf.toString('utf8')
      const lines = text.split('\n')
      this.remainders.set(file, lines.pop() ?? '')
      for (const line of lines) {
        if (!line.trim()) continue
        for (const e of parser.parseLine(line)) onEvent(e)
        if (parser.rejected) return
      }
    } finally {
      await fh.close()
    }
  }
}
