import { Parser, Language, Query } from 'web-tree-sitter'
import { grammarWasmPath, runtimeWasmPath } from './lang.js'
import type { Lang } from './types.js'

/**
 * Lazy singleton around web-tree-sitter: the runtime is initialized once and
 * each grammar is loaded (and its queries compiled) on first use. All grammar
 * wasm ships with codometer — no network, no native builds.
 */

// ---- outline queries ----------------------------------------------------
// Convention: every pattern captures the definition node as @def.<kind> and
// its name as @name. Kind refinement (function→method inside a class/impl)
// happens in outline.ts by walking ancestors.

const TS_BASE = `
  (function_declaration name: (identifier) @name) @def.function
  (generator_function_declaration name: (identifier) @name) @def.function
  (method_definition name: (property_identifier) @name) @def.method
  (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)]) @def.function
`

const OUTLINE_QUERIES: Record<Lang, string> = {
  javascript: `
    ${TS_BASE}
    (class_declaration name: (identifier) @name) @def.class
  `,
  typescript: `
    ${TS_BASE}
    (class_declaration name: (type_identifier) @name) @def.class
    (abstract_class_declaration name: (type_identifier) @name) @def.class
    (interface_declaration name: (type_identifier) @name) @def.interface
    (type_alias_declaration name: (type_identifier) @name) @def.type
    (enum_declaration name: (identifier) @name) @def.enum
  `,
  tsx: `
    ${TS_BASE}
    (class_declaration name: (type_identifier) @name) @def.class
    (abstract_class_declaration name: (type_identifier) @name) @def.class
    (interface_declaration name: (type_identifier) @name) @def.interface
    (type_alias_declaration name: (type_identifier) @name) @def.type
    (enum_declaration name: (identifier) @name) @def.enum
  `,
  python: `
    (function_definition name: (identifier) @name) @def.function
    (class_definition name: (identifier) @name) @def.class
  `,
  go: `
    (function_declaration name: (identifier) @name) @def.function
    (method_declaration name: (field_identifier) @name) @def.method
    (type_spec name: (type_identifier) @name type: (struct_type)) @def.struct
    (type_spec name: (type_identifier) @name type: (interface_type)) @def.interface
  `,
  rust: `
    (function_item name: (identifier) @name) @def.function
    (function_signature_item name: (identifier) @name) @def.function
    (struct_item name: (type_identifier) @name) @def.struct
    (enum_item name: (type_identifier) @name) @def.enum
    (trait_item name: (type_identifier) @name) @def.trait
  `,
  java: `
    (class_declaration name: (identifier) @name) @def.class
    (interface_declaration name: (identifier) @name) @def.interface
    (enum_declaration name: (identifier) @name) @def.enum
    (method_declaration name: (identifier) @name) @def.method
    (constructor_declaration name: (identifier) @name) @def.method
  `,
}

// ---- import queries -----------------------------------------------------
// Convention: @spec captures the specifier text (quotes stripped in code).

const TS_IMPORTS = `
  (import_statement source: (string (string_fragment) @spec))
  (export_statement source: (string (string_fragment) @spec))
  (call_expression function: (identifier) @_fn arguments: (arguments (string (string_fragment) @spec)) (#eq? @_fn "require"))
  (call_expression function: (import) arguments: (arguments (string (string_fragment) @spec)))
`

const IMPORT_QUERIES: Record<Lang, string> = {
  javascript: TS_IMPORTS,
  typescript: TS_IMPORTS,
  tsx: TS_IMPORTS,
  python: `
    (import_statement name: (dotted_name) @spec)
    (import_statement name: (aliased_import name: (dotted_name) @spec))
    (import_from_statement module_name: (dotted_name) @spec)
    (import_from_statement module_name: (relative_import) @spec)
  `,
  go: `
    (import_spec path: (interpreted_string_literal) @spec)
  `,
  rust: `
    (use_declaration argument: (_) @spec)
    (mod_item name: (identifier) @spec !body)
  `,
  java: `
    (import_declaration (scoped_identifier) @spec)
  `,
}

// ---- call-site queries ---------------------------------------------------
// Convention: @callee captures the called name (last identifier), @qual the
// receiver/qualifier when present. Purely syntactic — resolution is a
// name-based heuristic in calls.ts, never type-aware.

const TS_CALLS = `
  (call_expression function: (identifier) @callee)
  (call_expression function: (member_expression object: (_) @qual property: (property_identifier) @callee))
  (new_expression constructor: (identifier) @callee)
`

const CALL_QUERIES: Record<Lang, string> = {
  javascript: TS_CALLS,
  typescript: TS_CALLS,
  tsx: TS_CALLS,
  python: `
    (call function: (identifier) @callee)
    (call function: (attribute object: (_) @qual attribute: (identifier) @callee))
  `,
  go: `
    (call_expression function: (identifier) @callee)
    (call_expression function: (selector_expression operand: (_) @qual field: (field_identifier) @callee))
  `,
  rust: `
    (call_expression function: (identifier) @callee)
    (call_expression function: (scoped_identifier path: (_) @qual name: (identifier) @callee))
    (call_expression function: (field_expression value: (_) @qual field: (field_identifier) @callee))
  `,
  java: `
    (method_invocation object: (_)? @qual name: (identifier) @callee)
    (object_creation_expression type: (type_identifier) @callee)
  `,
}

interface LangHandle {
  language: Language
  outline: Query
  imports: Query
  calls: Query
}

let initPromise: Promise<void> | null = null
const handles = new Map<Lang, Promise<LangHandle>>()

async function ensureInit(): Promise<void> {
  initPromise ??= Parser.init({
    locateFile: (name: string) => (name === 'web-tree-sitter.wasm' ? runtimeWasmPath() : name),
  })
  await initPromise
}

export async function langHandle(lang: Lang): Promise<LangHandle> {
  let h = handles.get(lang)
  if (!h) {
    h = (async () => {
      await ensureInit()
      const language = await Language.load(grammarWasmPath(lang))
      return {
        language,
        outline: new Query(language, OUTLINE_QUERIES[lang]),
        imports: new Query(language, IMPORT_QUERIES[lang]),
        calls: new Query(language, CALL_QUERIES[lang]),
      }
    })()
    handles.set(lang, h)
  }
  return h
}

export async function parse(lang: Lang, source: string) {
  const h = await langHandle(lang)
  const parser = new Parser()
  parser.setLanguage(h.language)
  const tree = parser.parse(source)
  parser.delete()
  return { tree, handle: h }
}
