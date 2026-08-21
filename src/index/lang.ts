import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Lang } from './types.js'

const EXT_TO_LANG: Record<string, Lang> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
}

export function langForPath(path: string): Lang | null {
  const m = path.match(/(\.[a-zA-Z]+)$/)
  return m?.[1] ? (EXT_TO_LANG[m[1].toLowerCase()] ?? null) : null
}

/** Grammar wasm filename per language (also the filename inside its npm package). */
const LANG_WASM: Record<Lang, { pkg: string; file: string }> = {
  typescript: { pkg: 'tree-sitter-typescript', file: 'tree-sitter-typescript.wasm' },
  tsx: { pkg: 'tree-sitter-typescript', file: 'tree-sitter-tsx.wasm' },
  javascript: { pkg: 'tree-sitter-javascript', file: 'tree-sitter-javascript.wasm' },
  python: { pkg: 'tree-sitter-python', file: 'tree-sitter-python.wasm' },
  go: { pkg: 'tree-sitter-go', file: 'tree-sitter-go.wasm' },
  rust: { pkg: 'tree-sitter-rust', file: 'tree-sitter-rust.wasm' },
  java: { pkg: 'tree-sitter-java', file: 'tree-sitter-java.wasm' },
}

const moduleDir = dirname(fileURLToPath(import.meta.url))

/**
 * Locate a wasm file. Bundled builds ship every grammar in `<dist>/grammars/`;
 * in dev we walk up to node_modules (grammar packages don't export wasm paths,
 * so require.resolve can't reach them).
 */
function locateWasm(pkg: string, file: string): string {
  const bundled = join(moduleDir, 'grammars', file)
  if (existsSync(bundled)) return bundled
  const bundledSibling = join(moduleDir, '..', 'grammars', file)
  if (existsSync(bundledSibling)) return bundledSibling
  for (let dir = moduleDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', pkg, file)
    if (existsSync(candidate)) return candidate
    if (dirname(dir) === dir) break
  }
  throw new Error(`codometer: cannot find ${file} (looked in dist/grammars and node_modules/${pkg})`)
}

export function grammarWasmPath(lang: Lang): string {
  const { pkg, file } = LANG_WASM[lang]
  return locateWasm(pkg, file)
}

/** The web-tree-sitter runtime wasm, needed by Parser.init(). */
export function runtimeWasmPath(): string {
  return locateWasm('web-tree-sitter', 'web-tree-sitter.wasm')
}

/** Every grammar wasm, for the build script to copy into dist/grammars. */
export function allWasmSources(): { pkg: string; file: string }[] {
  const seen = new Set<string>()
  const out: { pkg: string; file: string }[] = [{ pkg: 'web-tree-sitter', file: 'web-tree-sitter.wasm' }]
  for (const { pkg, file } of Object.values(LANG_WASM)) {
    if (!seen.has(file)) {
      seen.add(file)
      out.push({ pkg, file })
    }
  }
  return out
}
