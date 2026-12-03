import { parse } from './parsers.js'
import type { CallEdge, CallSite, Lang, SymbolInfo } from './types.js'

/**
 * Heuristic syntactic call graph (§7 revision): tree-sitter call sites plus
 * name-based resolution — same-file symbols first, then top-level names of
 * imported files, then the qualifier as a type name (`Struct::new`,
 * `Foo.bar` statics). No type resolution, no re-export following, no
 * cross-file method dispatch; unresolved calls are kept as names.
 */

/** Memory bound for generated/minified sources. */
const MAX_SITES = 3000
/** Module machinery, not calls worth graphing. */
const NOISE = new Set(['require'])

/** Extract call sites from source. Pure function of (lang, content). */
export async function extractCallSites(lang: Lang, source: string): Promise<CallSite[]> {
  const { tree, handle } = await parse(lang, source)
  if (!tree) return []
  try {
    const sites: CallSite[] = []
    for (const m of handle.calls.matches(tree.rootNode)) {
      let name: string | null = null
      let qualifier: string | null = null
      let line = 0
      for (const c of m.captures) {
        if (c.name === 'callee') {
          name = c.node.text
          line = c.node.startPosition.row + 1
        } else if (c.name === 'qual') {
          qualifier = c.node.text.slice(0, 64)
        }
      }
      if (!name || NOISE.has(name)) continue
      sites.push({ name, qualifier, line })
      if (sites.length >= MAX_SITES) break
    }
    return sites
  } finally {
    tree.delete()
  }
}

/** What resolution needs from the index — plain data, so it stays pure. */
export interface CallResolveContext {
  /** Symbols of a file ([] when not outlined). */
  symbolsOf: (path: string) => SymbolInfo[]
  /** Resolved intra-repo files imported by `path`, sorted — order is the tie-break. */
  importsOf: (path: string) => string[]
}

function symbolKey(s: SymbolInfo): string {
  return s.container ? `${s.container}.${s.name}` : s.name
}

/** Innermost symbol whose line span contains `line` (smallest span wins). */
function containingSymbol(symbols: SymbolInfo[], line: number): SymbolInfo | null {
  let best: SymbolInfo | null = null
  for (const s of symbols) {
    if (line < s.startLine || line > s.endLine) continue
    if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s
  }
  return best
}

/** Prefer top-level over members, then earliest definition — deterministic. */
function bestByName(symbols: SymbolInfo[], name: string, container?: string | null): SymbolInfo | null {
  let best: SymbolInfo | null = null
  for (const s of symbols) {
    if (s.name !== name) continue
    if (container !== undefined && s.container !== container) continue
    if (!best) {
      best = s
      continue
    }
    const sTop = s.container === null
    const bestTop = best.container === null
    if (sTop !== bestTop ? sTop : s.startLine < best.startLine) best = s
  }
  return best
}

const SIMPLE_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/**
 * Resolve extracted call sites to edges. Deterministic: pure function of the
 * sites plus what the context returns (itself derived from file contents).
 */
export function resolveCalls(fromFile: string, sites: CallSite[], ctx: CallResolveContext): CallEdge[] {
  const own = ctx.symbolsOf(fromFile)
  const imported = ctx.importsOf(fromFile)

  const edges: CallEdge[] = []
  for (const site of sites) {
    const enclosing = containingSymbol(own, site.line)
    const fromSymbol = enclosing ? symbolKey(enclosing) : null

    let to: { file: string; symbol: SymbolInfo } | null = null

    // 1. `this.x()` / `self.x()` — a sibling member of the enclosing container.
    if ((site.qualifier === 'this' || site.qualifier === 'self') && enclosing?.container) {
      const s = bestByName(own, site.name, enclosing.container)
      if (s) to = { file: fromFile, symbol: s }
    }
    // 2. Same-file by name.
    if (!to) {
      const s = bestByName(own, site.name)
      if (s) to = { file: fromFile, symbol: s }
    }
    // 3. Top-level names of imported files, first (path-sorted) hit wins.
    if (!to) {
      for (const f of imported) {
        const s = bestByName(ctx.symbolsOf(f), site.name, null)
        if (s) {
          to = { file: f, symbol: s }
          break
        }
      }
    }
    // 4. Qualifier as a type name: `Struct::new()`, `Foo.bar()` statics.
    if (!to && site.qualifier && SIMPLE_IDENT.test(site.qualifier)) {
      const s = bestByName(own, site.qualifier, null)
      if (s) to = { file: fromFile, symbol: s }
      else {
        for (const f of imported) {
          const t = bestByName(ctx.symbolsOf(f), site.qualifier, null)
          if (t) {
            to = { file: f, symbol: t }
            break
          }
        }
      }
    }

    edges.push({
      fromFile,
      fromSymbol,
      name: site.name,
      qualifier: site.qualifier,
      line: site.line,
      toFile: to ? to.file : null,
      toSymbol: to ? symbolKey(to.symbol) : null,
      resolved: to !== null,
    })
  }
  return edges
}
