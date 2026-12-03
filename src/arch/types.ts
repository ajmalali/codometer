/**
 * Architecture map — the one LLM-derived artifact in codometer (§"LLM
 * involvement" revision, 2026-08-23). The map is generated once on explicit
 * user request, validated and repaired deterministically against the index,
 * cached as JSON next to the event DB, and from then on the renderer is a
 * pure function of `(index, archMap)`. Codometer itself never talks to the
 * network — generation shells out to the user's local `claude` CLI.
 */

/** What the LLM returns (after JSON extraction), before validation. */
export interface RawArchModule {
  id: string
  name: string
  description: string
  /** Repo-relative paths; a directory claims its whole subtree. */
  paths: string[]
  /** Up to ~8 notable files with a short role each. */
  keyFiles?: { path: string; role: string }[]
}

export interface RawArchMap {
  summary: string
  modules: RawArchModule[]
}

/** A validated module: explicit file membership, resolved from path claims. */
export interface ArchModule {
  id: string
  name: string
  description: string
  /** The path claims that survived validation (dirs and files). */
  paths: string[]
  /** Every indexed file resolved into this module (repo-relative, sorted). */
  files: string[]
  keyFiles: { path: string; role: string }[]
  /** True for the synthesized catch-all holding unassigned files. */
  synthesized?: boolean
}

export interface ArchMap {
  version: 1
  generatedAt: string
  /** Engine that produced it, e.g. 'claude-cli'. */
  source: string
  model?: string
  summary: string
  modules: ArchModule[]
}

/**
 * What's persisted on disk (`~/.codometer/data/<repoId>.arch.json`): the raw
 * LLM claims plus provenance. Resolution against the *current* index happens
 * on every serve, so dir claims absorb files added later and deleted files
 * drop out without invalidating the map.
 */
export interface CachedArch {
  version: 1
  generatedAt: string
  source: string
  model?: string
  raw: RawArchMap
}

/** Server-side generation status, mirrored to the UI. */
export type ArchStatus =
  | { state: 'none' }
  | { state: 'generating'; startedAt: string }
  | { state: 'ready'; map: ArchMap }
  | { state: 'error'; error: string }
