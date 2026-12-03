export type CommandClass = 'test' | 'typecheck' | 'lint' | 'build' | 'install' | 'git' | 'other'

/** First match wins — test before build so `npm test` never reads as other. */
const CLASS_PATTERNS: [CommandClass, RegExp][] = [
  [
    'test',
    /\b(vitest|jest|pytest|playwright test|go test|cargo test|cargo nextest|npm test|npm run test[\w:.-]*|pnpm test|pnpm run test[\w:.-]*|yarn test|bun test|node --test|mocha|rspec|phpunit|ctest|mvn test|gradlew? test)\b/,
  ],
  ['typecheck', /\b(tsc\b[^|;&]*--noEmit|mypy|pyright|svelte-check|vue-tsc)\b/],
  ['lint', /\b(eslint|ruff|flake8|pylint|cargo clippy|golangci-lint|prettier|biome|oxlint|shellcheck)\b/],
  [
    'build',
    /\b(npm run build|pnpm( run)? build|yarn( run)? build|vite build|next build|tsc\b|cargo build|go build|make\b|gradlew? (build|assemble)|mvn (package|install|compile)|esbuild|webpack|rollup|turbo( run)? build)\b/,
  ],
  ['install', /\b(npm (i|install|ci)|pnpm (i|install)|yarn install|pip install|uv (pip|add|sync)|cargo add|go get|brew install)\b/],
  ['git', /^\s*git\b/],
]

export function classifyCommand(command: string): CommandClass {
  for (const [cls, re] of CLASS_PATTERNS) if (re.test(command)) return cls
  return 'other'
}
