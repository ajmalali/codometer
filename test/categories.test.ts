import { test } from 'node:test'
import assert from 'node:assert/strict'
import { categorize } from '../src/layout/categories.js'

test('directory segments categorize files: shallowest region claims the subtree', () => {
  assert.equal(categorize('src/server.ts', false), 'source')
  assert.equal(categorize('test/layout.test.ts', false), 'test')
  assert.equal(categorize('docs/guide.md', false), 'docs')
  assert.equal(categorize('public/logo.svg', false), 'assets')
  assert.equal(categorize('scripts/build.mjs', false), 'scripts')
  assert.equal(categorize('vendor/lib.js', false), 'vendor')
  assert.equal(categorize('db/migrations/001_init.sql', false), 'data')
  assert.equal(categorize('.github/workflows/ci.yml', false), 'config')
  // non-source regions are sticky — generated api docs stay docs, vendored src stays vendor
  assert.equal(categorize('docs/v4/external/com.foo/index.html', false), 'docs')
  assert.equal(categorize('vendor/pkg/src/main.js', false), 'vendor')
  assert.equal(categorize('test/fixtures/data/rows.json', false), 'test')
})

test('source regions are refined by deeper non-source segments', () => {
  assert.equal(categorize('src/components/__tests__/button.test.tsx', false), 'test')
  assert.equal(categorize('packages/web/test/app.test.ts', false), 'test')
  assert.equal(categorize('app/assets/images/logo.png', false), 'assets')
  assert.equal(categorize('src/lib/util.ts', false), 'source')
})

test('directories categorize by their own name', () => {
  assert.equal(categorize('src', true), 'source')
  assert.equal(categorize('src/adapters', true), 'source')
  assert.equal(categorize('test', true), 'test')
  assert.equal(categorize('docs', true), 'docs')
  assert.equal(categorize('', true), 'other')
})

test('filename fallbacks when no directory matches', () => {
  assert.equal(categorize('main.py', false), 'source')
  assert.equal(categorize('README.md', false), 'docs')
  assert.equal(categorize('LICENSE', false), 'docs')
  assert.equal(categorize('package.json', false), 'config')
  assert.equal(categorize('package-lock.json', false), 'vendor')
  assert.equal(categorize('.prettierrc', false), 'config')
  assert.equal(categorize('.env.local', false), 'config')
  assert.equal(categorize('foo.spec.ts', false), 'test')
  assert.equal(categorize('vite.config.ts', false), 'config')
  assert.equal(categorize('logo.png', false), 'assets')
  assert.equal(categorize('report.csv', false), 'data')
  assert.equal(categorize('deploy.sh', false), 'scripts')
  assert.equal(categorize('mystery.xyz', false), 'other')
})
