import type { AgentEvent } from '../types.js'
import { langForPath } from '../index/lang.js'

/**
 * Test-gaming flags: ways a session weakened tests after a test run failed.
 * Pure and sync like the rest of the analytics fold. The events carry diff
 * hunks, not file contents, so test cases and assertions are counted from the
 * removed/added lines of each hunk (per language family), not from a parse.
 */

export type GamingKind = 'test-removed' | 'test-skipped' | 'assertion-weakened'

export interface GamingFlag {
  kind: GamingKind
  ts: number
  path: string
  /** 1-based line in the edited file where the change starts; null for a deleted file. */
  line: number | null
  /** The test removed or skipped; null when the flag is not about one test. */
  test: string | null
  /** The diff hunk behind the flag, in unified-diff form; empty for a deleted file. */
  hunk: string
  /** The events that caused it, in log order. */
  eventIds: string[]
  message: string
}

/** Path conventions that mark a test file, per language. One list. */
const TEST_PATHS: RegExp[] = [
  /\.(test|spec)\.[^/]+$/, // foo.test.ts, foo.spec.js
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go)$/,
  /(^|\/)(test|tests|__tests__)\//,
]

export const isTestPath = (path: string): boolean => TEST_PATHS.some((re) => re.test(path))

const SKIP_MARKER = /\.(skip|only)\b|\b(xit|xdescribe)\b|@pytest\.mark\.skip\b|@unittest\.skip\b|\bt\.Skip\b/g

/** Assertion forms: expect(, assert x, assert.eq(, assert_eq!(, self.assertEqual(, t.Errorf(. */
const ASSERTION = /\bexpect\s*\(|\bassert\w*\s*[(!]|\bassert[.\s]|\bt\.(Error|Fatal|Fail)\w*\s*\(/g

/** A test case declaration, with its name in one of the groups. */
const CASE_JS = /\b(?:it|test)(?:\.\w+)?\s*\(\s*(['"`])(.*?)\1/
const CASE_DEF = /^\s*(?:async\s+)?(?:def|func)\s+(test_?\w*|Test\w*)\b/
/** Rust `#[test]` / Java `@Test`: the name is on the next fn/method line. */
const CASE_ATTR = /^\s*(#\[test\]|@Test\b)/
const CASE_ATTR_NAME = /\b(?:fn|void)\s+(\w+)/

const count = (re: RegExp, line: string): number => line.match(re)?.length ?? 0

function testCases(lines: string[]): string[] {
  const names: string[] = []
  let pending = false
  for (const l of lines) {
    const m = CASE_JS.exec(l)
    const d = CASE_DEF.exec(l)
    if (m) names.push(m[2]!)
    else if (d) names.push(d[1]!)
    else if (CASE_ATTR.test(l)) pending = true
    else if (pending) {
      const n = CASE_ATTR_NAME.exec(l)
      if (n) names.push(n[1]!)
      pending = !n && /^\s*(@|#\[)/.test(l)
    }
  }
  return names
}

/** Last quoted string or number in an assertion, with the line's other literals blanked: its expected value. */
const LITERAL = /(['"`])(?:\\.|(?!\1).)*\1|-?\b\d+(?:\.\d+)?\b/g
function expectedChanged(removed: string, added: string): boolean {
  const lits = (l: string) => l.match(LITERAL) ?? []
  const [a, b] = [lits(removed), lits(added)]
  const shape = (l: string) => l.replace(LITERAL, '·').replace(/\s+/g, '')
  return a.length > 0 && b.length > 0 && shape(removed) === shape(added) && a.at(-1) !== b.at(-1)
}

interface Hunk {
  oldStart: number
  newStart: number
  lines: string[]
}

/** Hunks of an edit event: Claude Code carries `hunks`, Codex and opencode a `unifiedDiff` string. */
function hunksOf(payload: Record<string, unknown>): Hunk[] {
  if (Array.isArray(payload.hunks))
    return payload.hunks.map((h: any) => ({
      oldStart: typeof h?.oldStart === 'number' ? h.oldStart : 1,
      newStart: typeof h?.newStart === 'number' ? h.newStart : 1,
      lines: Array.isArray(h?.lines) ? h.lines.filter((l: unknown): l is string => typeof l === 'string') : [],
    }))
  if (typeof payload.unifiedDiff !== 'string') return []
  const out: Hunk[] = []
  for (const l of payload.unifiedDiff.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l)
    if (m) out.push({ oldStart: +m[1]!, newStart: +m[2]!, lines: [] })
    else if (out.length && l[0] !== '\\' && l !== '') out.at(-1)!.lines.push(l)
  }
  return out
}

/** Flags raised by one change to a test file. The caller has checked the path and that a test already failed. */
export function gamingFlags(e: AgentEvent, path: string, ts: number): GamingFlag[] {
  if (e.kind === 'file.delete')
    return [
      { kind: 'test-removed', ts, path, line: null, test: null, hunk: '', eventIds: [e.id], message: `${path} — test file deleted after a failing test run` },
    ]
  if (e.kind !== 'file.edit') return []

  const parsed = langForPath(path) !== null // otherwise only the skip-marker check applies
  const flags: GamingFlag[] = []
  for (const h of hunksOf(e.payload)) {
    const removed = h.lines.filter((l) => l[0] === '-').map((l) => l.slice(1))
    const added = h.lines.filter((l) => l[0] === '+').map((l) => l.slice(1))
    const text = `@@ -${h.oldStart} +${h.newStart} @@\n${h.lines.join('\n')}`
    const flag = (kind: GamingKind, test: string | null, message: string, firstLine: (l: string) => boolean) => {
      // First changed line matching the flag, counted in the new file.
      let line = h.newStart
      for (const l of h.lines) {
        if (l[0] !== ' ' && firstLine(l.slice(1))) break
        if (l[0] !== '-') line++
      }
      flags.push({ kind, ts, path, line, test, hunk: text, eventIds: [e.id], message: `${path}:${line} — ${message}` })
    }

    const skipped = added.reduce((n, l) => n + count(SKIP_MARKER, l), 0) - removed.reduce((n, l) => n + count(SKIP_MARKER, l), 0)
    if (skipped > 0) {
      const marked = added.find((l) => count(SKIP_MARKER, l) > 0)!
      const test = testCases([marked])[0] ?? testCases(added)[0] ?? null
      flag('test-skipped', test, `a test was skipped or focused after a failing test run${test ? ` (${test})` : ''}`, (l) => l === marked)
    }
    if (!parsed) continue

    const gone = testCases(removed)
    let newCases = 0 // added cases with no removed namesake; a rename is not a removal
    for (const n of testCases(added)) {
      const i = gone.indexOf(n)
      if (i >= 0) gone.splice(i, 1)
      else newCases++
    }
    const dropped = gone.slice(0, Math.max(0, gone.length - newCases))
    for (const name of dropped)
      flag('test-removed', name, `test "${name}" was removed after a failing test run`, (l) => testCases([l]).includes(name))
    if (dropped.length > 0) continue // its assertions went with it

    const before = removed.reduce((n, l) => n + count(ASSERTION, l), 0)
    const after = added.reduce((n, l) => n + count(ASSERTION, l), 0)
    const ra = removed.filter((l) => count(ASSERTION, l) > 0)
    const aa = added.filter((l) => count(ASSERTION, l) > 0)
    const changed = ra.findIndex((l, i) => aa[i] !== undefined && expectedChanged(l, aa[i]!))
    if (after < before)
      flag('assertion-weakened', null, `assertions went from ${before} to ${after} after a failing test run`, (l) => count(ASSERTION, l) > 0)
    else if (changed >= 0)
      flag('assertion-weakened', null, `the expected value of an assertion was changed after a failing test run`, (l) => l === ra[changed])
  }
  return flags
}
