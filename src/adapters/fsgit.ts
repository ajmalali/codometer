import { watch, type FSWatcher } from 'chokidar'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, watch as fsWatch, type FSWatcher as NodeFSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import ignoreModule, { type Ignore } from 'ignore'

// ignore ships CJS; under NodeNext its callable default needs unwrapping.
const ignore = ((ignoreModule as any).default ?? ignoreModule) as () => Ignore
import type { DraftEvent } from '../types.js'
import type { Adapter } from './types.js'
import type { RepoInfo } from '../repo.js'

const ALWAYS_IGNORED = ['.git', 'node_modules', '.DS_Store', 'dist', 'build', '.next', '.turbo', 'coverage']

/**
 * Tier 0: sees *that* files changed for any agent or human — no reads, no
 * intent. Also watches .git internals for commits and branch switches.
 * Emits raw FS drafts with attribution 'unknown'; the reconciler upstream
 * drops the ones an adapter already reported.
 */
export class FsGitAdapter implements Adapter {
  id = 'fs-git'
  private repo: RepoInfo
  private ig: Ignore
  private fsWatcher: NodeFSWatcher | null = null
  private gitWatcher: FSWatcher | null = null
  private lastBranch: string | null = null
  private lastHead: string | null = null

  constructor(repo: RepoInfo) {
    this.repo = repo
    this.ig = ignore()
    this.ig.add(ALWAYS_IGNORED.map((d) => `${d}/`))
    this.ig.add(ALWAYS_IGNORED)
    const gitignorePath = join(repo.root, '.gitignore')
    if (existsSync(gitignorePath)) {
      try {
        this.ig.add(readFileSync(gitignorePath, 'utf8'))
      } catch {
        /* unreadable .gitignore: fall back to defaults */
      }
    }
  }

  async detect(): Promise<boolean> {
    return true // always available
  }

  async *backfill(): AsyncIterable<DraftEvent> {
    // No history without git archaeology (out of scope for v1): FS layer is live-only.
  }

  private isIgnored(absPath: string): boolean {
    const rel = relative(this.repo.root, absPath)
    if (!rel || rel.startsWith('..')) return true
    return this.ig.ignores(rel.split(sep).join('/'))
  }

  subscribe(onEvent: (e: DraftEvent) => void): () => void {
    const base = {
      repoId: this.repo.repoId,
      sessionId: null,
      agent: 'unknown' as const,
      attribution: 'unknown' as const,
      uniq: null,
    }
    const fileEvent = (kind: 'file.write' | 'file.delete', path: string) => {
      onEvent({
        ...base,
        source: 'fs',
        ts: new Date().toISOString(),
        kind,
        payload: { path },
      })
    }

    // Native recursive watch: one FSEvents/ReadDirectoryChangesW handle for
    // the whole tree. chokidar v4 (no fsevents) opens a kqueue fd per entry,
    // which EMFILEs on big trees — learned the hard way.
    this.fsWatcher = fsWatch(this.repo.root, { recursive: true }, (_type, filename) => {
      if (!filename) return
      const abs = join(this.repo.root, filename.toString())
      if (this.isIgnored(abs)) return
      stat(abs).then(
        (s) => {
          if (s.isFile()) fileEvent('file.write', abs)
        },
        () => fileEvent('file.delete', abs) // stat failed → the path is gone
      )
    })

    if (this.repo.gitDir) {
      const gitDir = this.repo.gitDir
      this.lastBranch = this.readBranch(gitDir)
      this.lastHead = this.resolveHead()
      this.gitWatcher = watch([join(gitDir, 'HEAD'), join(gitDir, 'refs', 'heads')], {
        ignoreInitial: true,
      })
      const onGitChange = () => {
        const branch = this.readBranch(gitDir)
        if (branch && branch !== this.lastBranch) {
          this.lastBranch = branch
          onEvent({
            ...base,
            source: 'git',
            ts: new Date().toISOString(),
            kind: 'branch.switch',
            payload: { branch },
          })
        }
        const head = this.resolveHead()
        if (head && head !== this.lastHead) {
          this.lastHead = head
          this.commitInfo(head).then((info) => {
            onEvent({
              ...base,
              source: 'git',
              ts: new Date().toISOString(),
              kind: 'commit',
              payload: { sha: head, branch: this.lastBranch, ...info },
            })
          })
        }
      }
      this.gitWatcher.on('change', onGitChange)
      this.gitWatcher.on('add', onGitChange)
    }

    return () => {
      this.fsWatcher?.close()
      void this.gitWatcher?.close()
      this.fsWatcher = null
      this.gitWatcher = null
    }
  }

  private readBranch(gitDir: string): string | null {
    try {
      const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
      const m = head.match(/^ref: refs\/heads\/(.+)$/)
      return m?.[1] ?? 'detached'
    } catch {
      return null
    }
  }

  private resolveHead(): string | null {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: this.repo.root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      return null
    }
  }

  private commitInfo(sha: string): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      execFile(
        'git',
        ['show', '--no-patch', '--format=%s%n%an', sha],
        { cwd: this.repo.root, encoding: 'utf8' },
        (err, stdout) => {
          if (err) return resolve({})
          const [subject, author] = stdout.trim().split('\n')
          resolve({ subject, author })
        }
      )
    })
  }
}
