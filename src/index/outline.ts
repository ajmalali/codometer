import type { Node } from 'web-tree-sitter'
import { parse } from './parsers.js'
import type { Lang, SymbolInfo, SymbolKind } from './types.js'

/** Node types that act as a "container" for methods, per language family. */
const CONTAINER_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'class_definition', // python
  'impl_item', // rust
  'trait_item', // rust
  'interface_declaration',
  'enum_declaration', // java enums can hold methods
  'object_definition',
])

/**
 * Extract a symbol outline from source. Deterministic, language-shallow:
 * top-level and class-level definitions only — per the scope fence, no call
 * graphs, no type resolution.
 */
export async function extractOutline(lang: Lang, source: string): Promise<SymbolInfo[]> {
  const { tree, handle } = await parse(lang, source)
  if (!tree) return []
  try {
    const matches = handle.outline.matches(tree.rootNode)
    const out: SymbolInfo[] = []
    const seen = new Set<string>()
    for (const m of matches) {
      let def: Node | null = null
      let kind: SymbolKind | null = null
      let name: string | null = null
      for (const c of m.captures) {
        if (c.name.startsWith('def.')) {
          def = c.node
          kind = c.name.slice(4) as SymbolKind
        } else if (c.name === 'name') {
          name = c.node.text
        }
      }
      if (!def || !kind || !name) continue

      const container = enclosingContainerName(def, lang)
      if (kind === 'function' && container && isMethodContext(def, lang)) kind = 'method'
      let effContainer = container
      if (lang === 'go' && kind === 'method') {
        // receiver type is the honest container for Go methods: `(s *Server)` → `Server`
        const recv = def.childForFieldName('receiver')?.text
        effContainer = recv ? (recv.replace(/[()*]/g, '').trim().split(/\s+/).pop() ?? null) : null
      }

      const key = `${kind}:${effContainer ?? ''}:${name}:${def.startIndex}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ name, kind, container: effContainer, signature: signatureOf(def), ...lines(def) })
    }
    out.sort((a, b) => a.startLine - b.startLine || a.name.localeCompare(b.name))
    return out
  } finally {
    tree.delete()
  }
}

function lines(node: Node): { startLine: number; endLine: number } {
  return { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 }
}

function signatureOf(def: Node): string | null {
  const params = def.childForFieldName('parameters')
  if (!params) return null
  const ret =
    def.childForFieldName('return_type')?.text ?? // ts/tsx/python/… where it's a field
    def.childForFieldName('result')?.text ?? // go
    null
  const sig = collapse(params.text) + (ret ? ` -> ${collapse(ret).replace(/^(->|:)\s*/, '')}` : '')
  return sig.length > 200 ? sig.slice(0, 200) + '…' : sig
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function enclosingContainerName(def: Node, lang: Lang): string | null {
  for (let n = def.parent; n; n = n.parent) {
    if (CONTAINER_TYPES.has(n.type)) {
      if (n.type === 'impl_item') {
        // rust: `impl Foo` / `impl Trait for Foo` — the type field is the container
        return n.childForFieldName('type')?.text ?? null
      }
      return n.childForFieldName('name')?.text ?? null
    }
    // Stop at another function boundary: nested closures aren't methods.
    if (lang === 'python' && n.type === 'function_definition' && n !== def) return null
  }
  return null
}

function isMethodContext(def: Node, lang: Lang): boolean {
  for (let n = def.parent; n; n = n.parent) {
    if (CONTAINER_TYPES.has(n.type)) return true
    if (lang === 'python' && n.type === 'function_definition' && n !== def) return false
  }
  return false
}
