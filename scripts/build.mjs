import { build } from 'esbuild'
import { build as viteBuild } from 'vite'
import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

mkdirSync('dist/ui', { recursive: true })
mkdirSync('dist/grammars', { recursive: true })

await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // node:sqlite et al are builtins; keep the bundle self-contained otherwise.
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
})

// The R3F frontend; outputs to dist/ui (served by src/server.ts).
await viteBuild({ configFile: 'ui/vite.config.ts', logLevel: 'warn' })

// Ship every wasm (runtime + grammars) inside dist so `npx codometer` needs no
// native builds and no network. Source packages are devDependencies only.
const WASMS = [
  ['web-tree-sitter', 'web-tree-sitter.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-typescript.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-tsx.wasm'],
  ['tree-sitter-javascript', 'tree-sitter-javascript.wasm'],
  ['tree-sitter-python', 'tree-sitter-python.wasm'],
  ['tree-sitter-go', 'tree-sitter-go.wasm'],
  ['tree-sitter-rust', 'tree-sitter-rust.wasm'],
  ['tree-sitter-java', 'tree-sitter-java.wasm'],
]
for (const [pkg, file] of WASMS) {
  cpSync(join('node_modules', pkg, file), join('dist', 'grammars', file))
}

console.log(`built dist/cli.js (+${WASMS.length} wasm grammars)`)
