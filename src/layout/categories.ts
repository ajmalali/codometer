/**
 * Deterministic folder/file categorization (no LLM — §"no LLM calls, ever").
 * A category is decided from path segments (deepest matching directory wins),
 * falling back to filename/extension conventions. Pure and shared by the
 * layout engine, the map colors, and the file tree.
 */

export type Category =
  | 'source'
  | 'test'
  | 'docs'
  | 'config'
  | 'assets'
  | 'scripts'
  | 'data'
  | 'vendor'
  | 'other'

export const CATEGORY_ORDER: Category[] = [
  'source',
  'test',
  'docs',
  'config',
  'assets',
  'scripts',
  'data',
  'vendor',
  'other',
]

export const CATEGORY_LABEL: Record<Category, string> = {
  source: 'source',
  test: 'tests',
  docs: 'docs',
  config: 'config',
  assets: 'assets',
  scripts: 'scripts',
  data: 'data',
  vendor: 'vendor/generated',
  other: 'other',
}

/**
 * Categorical colors validated (CVD + contrast) against the map surface
 * (#0b0e14) with the dataviz palette validator. 'other' is deliberately the
 * neutral base — unclassified files read as ground, not as a ninth hue.
 */
export const CATEGORY_CSS: Record<Category, string> = {
  source: '#3987e5',
  test: '#199e70',
  docs: '#9085e9',
  config: '#c98500',
  assets: '#d55181',
  scripts: '#d95926',
  data: '#008300',
  vendor: '#e66767',
  other: '#8b949e',
}

const DIR_CATEGORY: Record<string, Category> = {}
const dirSet = (cat: Category, names: string[]) => {
  for (const n of names) DIR_CATEGORY[n] = cat
}
dirSet('test', [
  'test', 'tests', '__tests__', '__mocks__', 'spec', 'specs', 'e2e',
  'cypress', 'playwright', 'fixtures', 'testdata', 'integration-tests',
])
dirSet('docs', ['docs', 'doc', 'documentation', 'wiki', 'adr', 'adrs', 'rfcs', 'examples', 'samples'])
dirSet('assets', [
  'assets', 'asset', 'public', 'static', 'images', 'img', 'media', 'fonts',
  'icons', 'sounds', 'audio', 'textures', 'wallpapers',
])
dirSet('scripts', ['scripts', 'script', 'tools', 'tooling', 'bin', 'hack', 'devtools', 'ci'])
dirSet('vendor', ['vendor', 'vendors', 'third_party', 'thirdparty', 'third-party', 'external', 'deps', 'generated'])
dirSet('data', [
  'data', 'datasets', 'dataset', 'db', 'database', 'migrations', 'seeds',
  'locales', 'i18n', 'translations', 'lang', 'sql',
])
dirSet('config', [
  'config', 'configs', 'conf', 'settings', '.config', '.github', '.gitlab',
  '.circleci', '.vscode', '.idea', '.claude', '.husky', 'dotfiles',
])
dirSet('source', [
  'src', 'lib', 'libs', 'app', 'apps', 'packages', 'pkg', 'core', 'server',
  'client', 'api', 'internal', 'cmd', 'ui', 'components', 'modules', 'services',
  'controllers', 'models', 'views', 'routes', 'handlers', 'middleware', 'utils',
  'helpers', 'hooks', 'stores', 'pages', 'widgets', 'plugins', 'crates',
])

const CODE_EXT = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs',
  'java', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php', 'swift', 'kt',
  'kts', 'scala', 'clj', 'ex', 'exs', 'erl', 'hs', 'ml', 'lua', 'zig', 'dart',
  'vue', 'svelte', 'astro', 'css', 'scss', 'less', 'html', 'sol', 'proto', 'graphql',
])
const DOC_EXT = new Set(['md', 'mdx', 'rst', 'txt', 'adoc', 'org'])
const CONFIG_EXT = new Set(['yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'editorconfig', 'env'])
const ASSET_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'bmp', 'tiff',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'wav', 'ogg', 'mp4', 'webm',
  'mov', 'glb', 'gltf', 'obj', 'fbx', 'pdf',
])
const DATA_EXT = new Set(['csv', 'tsv', 'parquet', 'sqlite', 'db', 'sql', 'ndjson', 'jsonl', 'xml', 'geojson'])
const SCRIPT_EXT = new Set(['sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'awk'])

const CONFIG_FILES = new Set([
  'package.json', 'tsconfig.json', 'jsconfig.json', 'dockerfile', 'makefile',
  'justfile', 'rakefile', 'gemfile', 'procfile', 'go.mod', 'go.sum',
  'cargo.toml', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt',
  '.gitignore', '.gitattributes', '.dockerignore', '.npmignore', '.nvmrc',
])
const VENDOR_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
  'cargo.lock', 'poetry.lock', 'composer.lock', 'gemfile.lock', 'uv.lock',
])
const DOC_FILES = new Set(['license', 'licence', 'copying', 'notice', 'authors', 'contributors', 'codeowners'])

/**
 * Categorize a repo-relative posix path. Directory-name matches win over
 * extension fallbacks. The shallowest matching segment claims the whole
 * subtree as its region (`docs/v4/external/…` stays docs, `vendor/lib/src/…`
 * stays vendor); the one exception is a source region, where a deeper
 * non-source segment refines it (`src/components/__tests__/x.ts` is a test).
 */
export function categorize(path: string, isDir: boolean): Category {
  if (path === '') return 'other'
  const segments = path.split('/')
  const dirSegments = isDir ? segments : segments.slice(0, -1)
  let region: Category | null = null
  let refined: Category | null = null
  for (const seg of dirSegments) {
    const cat = DIR_CATEGORY[seg.toLowerCase()]
    if (!cat) continue
    if (region === null) region = cat
    if (region === 'source' && cat !== 'source') refined = cat
  }
  if (region && region !== 'source') return region
  if (refined) return refined
  if (region) return region
  if (isDir) return 'other'

  const name = segments[segments.length - 1]!.toLowerCase()
  if (VENDOR_FILES.has(name)) return 'vendor'
  if (CONFIG_FILES.has(name)) return 'config'
  const stem = name.replace(/\.[^.]+$/, '')
  if (DOC_FILES.has(stem) || DOC_FILES.has(name)) return 'docs'
  if (stem === 'readme' || stem === 'changelog' || name === 'readme' || name === 'changelog') return 'docs'
  // dotfile configs: .prettierrc, .eslintrc.json, .babelrc, .env.local, …
  if (name.startsWith('.env')) return 'config'
  if (/^\..*rc(\..+)?$/.test(name)) return 'config'
  if (/\.(test|spec)\.[^.]+$/.test(name)) return 'test'
  if (/\.config\.[^.]+$/.test(name)) return 'config'
  if (name.endsWith('.d.ts')) return 'source'
  if (name.endsWith('.min.js') || name.endsWith('.min.css') || name.endsWith('.map')) return 'vendor'

  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  if (CODE_EXT.has(ext)) return 'source'
  if (DOC_EXT.has(ext)) return 'docs'
  if (ext === 'json') return 'data'
  if (CONFIG_EXT.has(ext)) return 'config'
  if (ASSET_EXT.has(ext)) return 'assets'
  if (DATA_EXT.has(ext)) return 'data'
  if (SCRIPT_EXT.has(ext)) return 'scripts'
  return 'other'
}
