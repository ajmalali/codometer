import { watch, type FSWatcher } from 'chokidar'
import { createReadStream, existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { DraftEvent } from '../../types.js'
import type { Adapter } from '../types.js'
import { claudeProjectDirName } from '../../repo.js'
import { parseTranscriptLine } from './parse.js'

/**
 * Tails Claude Code transcripts in ~/.claude/projects/<munged-cwd>/*.jsonl.
 * Backfill reads existing files whole; subscribe watches the directory and
 * reads appended bytes from a per-file offset, buffering partial lines.
 */
export class ClaudeTranscriptAdapter implements Adapter {
  id = 'claude-transcripts'
  private dir: string
  private repoId: string
  private offsets = new Map<string, number>()
  private remainders = new Map<string, string>()
  private watcher: FSWatcher | null = null

  constructor(repoRoot: string, repoId: string, claudeHome = join(homedir(), '.claude')) {
    this.dir = join(claudeHome, 'projects', claudeProjectDirName(repoRoot))
    this.repoId = repoId
  }

  get transcriptDir(): string {
    return this.dir
  }

  async detect(): Promise<boolean> {
    if (!existsSync(this.dir)) return false
    const files = await this.transcriptFiles()
    return files.length > 0
  }

  private async transcriptFiles(): Promise<string[]> {
    const names = await readdir(this.dir)
    return names
      .filter((n) => n.endsWith('.jsonl'))
      .sort()
      .map((n) => join(this.dir, n))
  }

  async *backfill(): AsyncIterable<DraftEvent> {
    if (!existsSync(this.dir)) return
    for (const file of await this.transcriptFiles()) {
      const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
      let bytes = 0
      for await (const line of rl) {
        bytes += Buffer.byteLength(line, 'utf8') + 1 // + newline
        for (const e of parseTranscriptLine(line, { repoId: this.repoId })) yield e
      }
      const size = (await stat(file)).size
      // If the file doesn't end in a newline, the last partial line was still
      // consumed by readline; start the tail from the true end of file.
      this.offsets.set(file, size)
      void bytes
    }
  }

  subscribe(onEvent: (e: DraftEvent) => void): () => void {
    this.watcher = watch(this.dir, { ignoreInitial: false, depth: 0 })
    const onFile = (path: string) => {
      if (!path.endsWith('.jsonl')) return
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
      const size = (await stat(file)).size
      let offset = this.offsets.get(file) ?? 0
      if (size < offset) {
        // Truncated/rewritten file: start over.
        offset = 0
        this.remainders.delete(file)
      }
      if (size === offset) return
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
          for (const e of parseTranscriptLine(line, { repoId: this.repoId })) onEvent(e)
        }
      } finally {
        await fh.close()
      }
    } catch {
      // File may have vanished mid-read; the next change event retries.
    } finally {
      this.draining.delete(file)
    }
  }
}
