import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractImportSpecs, resolveImport, type ResolveContext } from '../src/index/imports.js'

test('ts/js import spec extraction: import, export-from, require, dynamic import', async () => {
  const src = `
import { a } from './a.js'
import type { T } from '../types'
export { b } from './b'
const c = require('./c')
const d = await import('./d')
import pkg from 'external-pkg'
`
  const specs = await extractImportSpecs('typescript', src)
  assert.deepEqual(specs, ['./a.js', '../types', './b', './c', './d', 'external-pkg'])
})

test('python import spec extraction', async () => {
  const src = `
import os
import numpy as np
from pkg.sub import thing
from . import sibling
from ..parent import other
`
  const specs = await extractImportSpecs('python', src)
  assert.deepEqual(specs, ['os', 'numpy', 'pkg.sub', '.', '..parent'])
})

test('go import spec extraction', async () => {
  const src = `
package main

import (
	"fmt"
	"example.com/mod/internal/server"
)
`
  const specs = await extractImportSpecs('go', src)
  assert.deepEqual(specs, ['fmt', 'example.com/mod/internal/server'])
})

test('rust use and mod extraction', async () => {
  const src = `
mod parser;
mod tests { }
use std::io;
use crate::parser::Parser;
`
  const specs = await extractImportSpecs('rust', src)
  assert.ok(specs.includes('parser'))
  assert.ok(specs.includes('std::io'))
  assert.ok(specs.includes('crate::parser::Parser'))
  assert.ok(!specs.includes('tests'))
})

test('java import extraction', async () => {
  const src = `
package com.example;
import java.util.List;
import com.example.util.Strings;
`
  const specs = await extractImportSpecs('java', src)
  assert.deepEqual(specs, ['java.util.List', 'com.example.util.Strings'])
})

// ---- resolution (pure) ---------------------------------------------------

const ctx = (files: string[], goModule: string | null = null): ResolveContext => {
  const dirs = new Set<string>([''])
  for (const f of files) {
    const parts = f.split('/')
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
  }
  return { files: new Set(files), dirs, goModule }
}

test('ts relative resolution: extension mapping and index files', () => {
  const c = ctx(['src/a.ts', 'src/b/index.tsx', 'src/types.ts', 'lib/util.js'])
  assert.equal(resolveImport('src/main.ts', './a.js', 'typescript', c).to, 'src/a.ts')
  assert.equal(resolveImport('src/main.ts', './a', 'typescript', c).to, 'src/a.ts')
  assert.equal(resolveImport('src/main.ts', './b', 'typescript', c).to, 'src/b/index.tsx')
  assert.equal(resolveImport('src/deep/x.ts', '../types', 'typescript', c).to, 'src/types.ts')
  const ext = resolveImport('src/main.ts', 'react', 'typescript', c)
  assert.equal(ext.to, null)
  assert.equal(ext.external, true)
  const missing = resolveImport('src/main.ts', './nope', 'typescript', c)
  assert.equal(missing.to, null)
  assert.equal(missing.external, false)
})

test('python resolution: absolute, relative, package __init__', () => {
  const c = ctx(['pkg/__init__.py', 'pkg/sub.py', 'pkg/deep/__init__.py', 'pkg/deep/mod.py', 'main.py'])
  assert.equal(resolveImport('main.py', 'pkg.sub', 'python', c).to, 'pkg/sub.py')
  assert.equal(resolveImport('main.py', 'pkg', 'python', c).to, 'pkg/__init__.py')
  assert.equal(resolveImport('pkg/sub.py', '.deep.mod', 'python', c).to, 'pkg/deep/mod.py')
  assert.equal(resolveImport('pkg/deep/mod.py', '..sub', 'python', c).to, 'pkg/sub.py')
  assert.equal(resolveImport('pkg/deep/mod.py', '.', 'python', c).to, 'pkg/deep/__init__.py')
  const std = resolveImport('main.py', 'os', 'python', c)
  assert.equal(std.external, true)
})

test('go resolution via go.mod module path', () => {
  const c = ctx(['go.mod', 'main.go', 'internal/server/server.go'], 'example.com/mod')
  assert.equal(resolveImport('main.go', 'example.com/mod/internal/server', 'go', c).to, 'internal/server')
  assert.equal(resolveImport('main.go', 'fmt', 'go', c).external, true)
})

test('rust resolution: mod decls, crate:: and super:: paths', () => {
  const c = ctx(['src/main.rs', 'src/parser.rs', 'src/net/mod.rs', 'src/net/tcp.rs'])
  assert.equal(resolveImport('src/main.rs', 'parser', 'rust', c).to, 'src/parser.rs')
  assert.equal(resolveImport('src/main.rs', 'net', 'rust', c).to, 'src/net/mod.rs')
  assert.equal(resolveImport('src/main.rs', 'crate::parser::Parser', 'rust', c).to, 'src/parser.rs')
  assert.equal(resolveImport('src/main.rs', 'crate::net::tcp::Listener', 'rust', c).to, 'src/net/tcp.rs')
  assert.equal(resolveImport('src/net/tcp.rs', 'super::mod', 'rust', c).external, false)
  assert.equal(resolveImport('src/main.rs', 'std::io', 'rust', c).external, true)
})

test('java resolution: package path suffix match', () => {
  const c = ctx(['src/main/java/com/example/util/Strings.java', 'Main.java'])
  assert.equal(
    resolveImport('Main.java', 'com.example.util.Strings', 'java', c).to,
    'src/main/java/com/example/util/Strings.java'
  )
  assert.equal(resolveImport('Main.java', 'java.util.List', 'java', c).external, true)
})
