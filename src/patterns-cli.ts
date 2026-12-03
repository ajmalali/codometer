import { existsSync } from 'node:fs'
import { computeAnalytics } from './analytics/analytics.js'
import { patternTable, type PatternGroup, type RateCell, type SplitBy } from './analytics/patterns.js'
import { EventStore } from './store.js'

/** `codometer patterns`: pattern rates in passing vs failing sessions, from the recorded event log. */
export function runPatterns(o: { dbPath: string; repoRoot: string; by?: string; json: boolean }): number {
  if (o.by !== undefined && o.by !== 'agent' && o.by !== 'model') {
    console.error(`--by must be "agent" or "model", got "${o.by}"`)
    return 2
  }
  if (!existsSync(o.dbPath)) {
    console.error(`no recorded events at ${o.dbPath} — run \`npx codometer\` in the repo first`)
    return 1
  }
  const store = new EventStore(o.dbPath)
  const analytics = computeAnalytics(store.all(), Date.now(), { repoRoot: o.repoRoot })
  store.close()
  const by: SplitBy | undefined = o.by
  const groups = patternTable(analytics.patterns, by)
  console.log(o.json ? JSON.stringify({ by: by ?? null, groups }, null, 2) : render(groups, by))
  return 0
}

const cell = (c: RateCell) => (c.rate === null ? '-' : `${c.withPattern}/${c.sessions} (${Math.round(c.rate * 100)}%)`)

function render(groups: PatternGroup[], by?: SplitBy): string {
  if (groups.length === 0) return 'no sessions recorded'
  const out: string[] = []
  for (const g of groups) {
    const { pass, fail, none } = g.sessions
    out.push(`${by ? `${by}: ${g.group}` : 'all sessions'} — ${pass} passing, ${fail} failing, ${none} with no outcome (no test command)`)
    const rows = [
      ['pattern', 'passing', 'failing', 'no outcome'],
      ...g.rows.map((r) => [r.pattern, cell(r.pass), cell(r.fail), cell(r.none)]),
      ['test-gaming', cell(g.testGaming.pass), cell(g.testGaming.fail), cell(g.testGaming.none)],
    ]
    const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)))
    for (const r of rows) out.push('  ' + r.map((c, i) => c.padEnd(width[i]!)).join('  ').trimEnd())
    out.push('')
  }
  return out.join('\n').trimEnd()
}
