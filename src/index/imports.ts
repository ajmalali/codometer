import { parse } from './parsers.js'
import type { Lang, ImportEdge } from './types.js'

/** Extract raw import specifiers from source. Quotes already stripped. */
export async function extractImportSpecs(lang: Lang, source: string): Promise<string[]> {
  const { tree, handle } = await parse(lang, source)
  if (!tree) return []
  try {
    const specs: string[] = []
    const seen = new Set<string>()
    for (const c of handle.imports.captures(tree.rootNode)) {
      if (c.name !== 'spec') continue
      const text = c.node.text.replace(/^["'`]|["'`]$/g, '')
      if (!text || seen.has(text)) continue
      seen.add(text)
      specs.push(text)
    }
    return specs
  } finally {
    tree.delete()
  }
}

/**
 * What the resolver needs to know about the repo. Kept as plain data so
 * resolution is a pure, testable function.
 */
export interface ResolveContext {
  /** All repo-relative file paths (posix). */
  files: Set<string>
  /** All repo-relative directory paths (posix), '' for the root. */
  dirs: Set<string>
  /** Module path from go.mod, if any. */
  goModule: string | null
}

const TSJS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

/**
 * Resolve one import specifier to a repo-relative path. Deterministic and
 * intentionally shallow: relative/intra-repo imports only — no tsconfig
 * paths, no node_modules, no PYTHONPATH. Unresolvable non-external specifiers
 * come back `{to: null, external: false}` rather than guessing.
 */
export function resolveImport(fromPath: string, spec: string, lang: Lang, ctx: ResolveContext): ImportEdge {
  const edge = (to: string | null, external: boolean): ImportEdge => ({ from: fromPath, specifier: spec, to, external })
  const fromDir = parentDir(fromPath)

  switch (lang) {
    case 'typescript':
    case 'tsx':
    case 'javascript': {
      if (!spec.startsWith('.')) return edge(null, true)
      const base = normalize(joinPosix(fromDir, spec))
      for (const cand of tsJsCandidates(base)) if (ctx.files.has(cand)) return edge(cand, false)
      return edge(null, false)
    }

    case 'python': {
      const dots = spec.match(/^\.+/)?.[0].length ?? 0
      const rest = spec.slice(dots).replace(/^\./, '')
      let baseDir: string
      if (dots > 0) {
        baseDir = fromDir
        for (let i = 1; i < dots; i++) baseDir = parentDir(baseDir)
      } else {
        baseDir = ''
      }
      const relPath = rest ? rest.split('.').join('/') : ''
      const candidates: string[] = []
      const stem = relPath ? joinPosix(baseDir, relPath) : baseDir
      if (relPath) candidates.push(`${stem}.py`, `${stem}/__init__.py`)
      else if (dots > 0) candidates.push(`${stem}/__init__.py`)
      if (dots === 0 && relPath) {
        // absolute imports may also be siblings of the importing file
        const sib = joinPosix(fromDir, relPath)
        candidates.push(`${sib}.py`, `${sib}/__init__.py`)
      }
      for (const cand of candidates.map(normalize)) if (ctx.files.has(cand)) return edge(cand, false)
      return edge(null, dots === 0)
    }

    case 'go': {
      if (ctx.goModule) {
        if (spec === ctx.goModule) return ctx.dirs.has('') ? edge('', false) : edge(null, false)
        if (spec.startsWith(ctx.goModule + '/')) {
          const dir = spec.slice(ctx.goModule.length + 1)
          return ctx.dirs.has(dir) ? edge(dir, false) : edge(null, false)
        }
      }
      return edge(null, true)
    }

    case 'rust': {
      const seg = spec.split('::').map((s) => s.trim())
      const head = seg[0]
      if (head === 'crate') {
        // crate::a::b::Item — link the longest path prefix that exists under src/
        for (let n = seg.length - 1; n >= 1; n--) {
          const p = 'src/' + seg.slice(1, n + 1).join('/')
          if (ctx.files.has(p + '.rs')) return edge(p + '.rs', false)
          if (ctx.files.has(p + '/mod.rs')) return edge(p + '/mod.rs', false)
        }
        return edge(null, false)
      }
      if (head === 'self' || head === 'super') {
        let baseDir = fromDir
        let i = 0
        while (seg[i] === 'super') {
          baseDir = parentDir(baseDir)
          i++
        }
        if (seg[i] === 'self') i++
        for (let n = seg.length - 1; n >= i; n--) {
          const p = joinPosix(baseDir, seg.slice(i, n + 1).join('/'))
          if (ctx.files.has(p + '.rs')) return edge(p + '.rs', false)
          if (ctx.files.has(p + '/mod.rs')) return edge(p + '/mod.rs', false)
        }
        return edge(null, false)
      }
      if (!spec.includes('::')) {
        // `mod foo;` — sibling file or dir module
        const p = joinPosix(fromDir, spec)
        if (ctx.files.has(p + '.rs')) return edge(p + '.rs', false)
        if (ctx.files.has(p + '/mod.rs')) return edge(p + '/mod.rs', false)
        return edge(null, false)
      }
      return edge(null, true) // std::, external crates
    }

    case 'java': {
      // a.b.C → any file ending in a/b/C.java
      const rel = spec.split('.').join('/') + '.java'
      if (ctx.files.has(rel)) return edge(rel, false)
      for (const f of ctx.files) if (f.endsWith('/' + rel)) return edge(f, false)
      return edge(null, true)
    }
  }
}

function tsJsCandidates(base: string): string[] {
  const out: string[] = [base]
  const known = TSJS_EXTS.find((e) => base.endsWith(e))
  if (known) {
    // NodeNext style: './x.js' on disk is x.ts — try sibling extensions too
    const stem = base.slice(0, -known.length)
    for (const e of TSJS_EXTS) out.push(stem + e)
  } else {
    for (const e of TSJS_EXTS) out.push(base + e)
    for (const e of TSJS_EXTS) out.push(`${base}/index${e}`)
  }
  return out
}

function joinPosix(dir: string, rel: string): string {
  return dir ? `${dir}/${rel}` : rel
}

function parentDir(path: string): string {
  const i = path.lastIndexOf('/')
  return i === -1 ? '' : path.slice(0, i)
}

/** Collapse '.' and '..' segments; stays repo-relative (never escapes above ''). */
function normalize(path: string): string {
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}
