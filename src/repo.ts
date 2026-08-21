import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'

export interface RepoInfo {
  root: string // absolute repo root (git toplevel, or the dir itself)
  repoId: string // stable identity; worktrees of one repo share it
  isGit: boolean
  gitDir: string | null // absolute path to the .git dir of this worktree
}

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export function detectRepo(dir: string): RepoInfo {
  const abs = realpathSync(resolve(dir))
  const toplevel = git(abs, 'rev-parse', '--show-toplevel')
  if (!toplevel) {
    return {
      root: abs,
      repoId: 'dir-' + createHash('sha256').update(abs).digest('hex').slice(0, 16),
      isGit: false,
      gitDir: null,
    }
  }
  // The common dir is shared across worktrees — it is the repo's identity.
  const commonDir = git(abs, 'rev-parse', '--git-common-dir')
  const gitDir = git(abs, 'rev-parse', '--absolute-git-dir')
  const identity = commonDir ? realpathSync(resolve(abs, commonDir)) : toplevel
  return {
    root: realpathSync(toplevel),
    repoId: 'git-' + createHash('sha256').update(identity).digest('hex').slice(0, 16),
    isGit: true,
    gitDir: gitDir && existsSync(gitDir) ? gitDir : null,
  }
}

/** Claude Code munges a project cwd into a directory name under ~/.claude/projects. */
export function claudeProjectDirName(repoRoot: string): string {
  return repoRoot.replace(/[^a-zA-Z0-9]/g, '-')
}
