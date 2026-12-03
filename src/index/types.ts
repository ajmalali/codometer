export type Lang = 'typescript' | 'tsx' | 'javascript' | 'python' | 'go' | 'rust' | 'java'

export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'struct'
  | 'trait'

export interface SymbolInfo {
  name: string
  kind: SymbolKind
  /** Enclosing class/struct/impl name for methods and nested defs. */
  container: string | null
  /** Parameter list (+ return type where the grammar exposes it), verbatim. */
  signature: string | null
  startLine: number // 1-based, inclusive
  endLine: number // 1-based, inclusive
}

export interface FileEntry {
  /** Repo-relative, posix separators. */
  path: string
  size: number
  lang: Lang | null
  /** Any path segment starts with '.' — filtered from the map by default. */
  hidden?: boolean
  /** Matched by git ignore rules — filtered from the map by default. */
  ignored?: boolean
}

export interface FileOutline {
  path: string
  lang: Lang
  /** sha256 of content; lets the indexer skip reparsing unchanged files. */
  contentHash: string
  symbols: SymbolInfo[]
}

/** One syntactic call site found by CALL_QUERIES. Pure function of file content. */
export interface CallSite {
  /** Callee name as written — the last identifier: `foo` in `a.b.foo(x)`. */
  name: string
  /** Receiver/qualifier text (`this`, `self`, `obj`, `pkg`); null for bare calls. */
  qualifier: string | null
  /** 1-based line of the call site. */
  line: number
}

/**
 * A heuristically resolved call edge. Symbol keys are `Container.name` for
 * members, bare `name` for top-level; `fromSymbol` null = module top level.
 * Resolution is name-based (same file first, then imported files) — no type
 * resolution, so `resolved: false` edges are kept and shown as names only.
 */
export interface CallEdge {
  fromFile: string
  fromSymbol: string | null
  name: string
  qualifier: string | null
  line: number
  toFile: string | null
  toSymbol: string | null
  resolved: boolean
}

export interface ImportEdge {
  /** Importing file, repo-relative. */
  from: string
  /** Raw specifier as written in the source. */
  specifier: string
  /** Resolved repo-relative path (file, or directory for Go packages); null if unresolved. */
  to: string | null
  /** True when the specifier clearly points outside the repo (npm package, stdlib, …). */
  external: boolean
}

export interface IndexSnapshot {
  status: 'building' | 'ready'
  root: string
  generatedAt: string | null
  fileCount: number
  bytesTotal: number
  byLang: Record<string, number>
  outlinedFiles: number
  symbolCount: number
  importEdges: number
  resolvedImports: number
  callSites: number
}
