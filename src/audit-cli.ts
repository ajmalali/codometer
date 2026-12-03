import { existsSync } from 'node:fs'
import { computePatterns } from './analytics/patterns.js'
import { EventStore } from './store.js'

/**
 * `codometer audit <session>`: the test-gaming flags of one session, from the
 * recorded event log. Exit 1 when there are any, 0 when none, 2 on bad input.
 */
export function runAudit(o: { dbPath: string; repoRoot: string; sessionId?: string }): number {
  if (!o.sessionId) {
    console.error('usage: codometer audit <session-id> [dir]')
    return 2
  }
  if (!existsSync(o.dbPath)) {
    console.error(`no recorded events at ${o.dbPath} — run \`npx codometer\` in the repo first`)
    return 2
  }
  const store = new EventStore(o.dbPath)
  const events = store.all().filter((e) => e.sessionId === o.sessionId)
  store.close()
  if (events.length === 0) {
    console.error(`no events recorded for session ${o.sessionId}`)
    return 2
  }
  const flags = computePatterns(events, { repoRoot: o.repoRoot })[0]?.gaming ?? []
  if (flags.length === 0) {
    console.log(`session ${o.sessionId}: no test gaming found`)
    return 0
  }
  console.log(`session ${o.sessionId}: ${flags.length} test-gaming flag${flags.length === 1 ? '' : 's'}`)
  for (const f of flags) {
    console.log(`\n${f.kind}  ${f.path}:${f.line ?? '-'}${f.test ? `  "${f.test}"` : ''}`)
    console.log(`  ${f.message}`)
    console.log(`  events: ${f.eventIds.join(', ')}`)
    if (f.hunk) for (const l of f.hunk.split('\n')) console.log(`    ${l}`)
  }
  return 1
}
