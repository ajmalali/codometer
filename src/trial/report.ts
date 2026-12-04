/** One graded run of one agent; one line of results.jsonl. */
export interface RunResult {
  run: string
  agent: string
  /** The model the ingested session used; the configured one when no session was found. */
  model: string | null
  verify: 'passed' | 'failed'
  /** Estimated from the ingested session(s); null when none was found. */
  costUsd: number | null
  wallMs: number
  filesChanged: string[]
  patterns: string[]
  testGaming: string[]
  sessions: string[]
  agentExit: number | null
  /** Set when the run could not be graded (e.g. its session could not be read). */
  error?: string
}

export interface TrialMeta {
  repo: string
  base: string
  reference: string | null
  issue: string
  verify: string
  generatedAt: string
}

const usd = (n: number | null) => (n === null ? 'unpriced' : `$${n.toFixed(4)}`)
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const list = (l: string[]) => (l.length ? l.join(', ') : '-')
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n')

/** The trial's markdown report: a comparison per agent and model, then every run. */
export function renderTrialReport(results: readonly RunResult[], meta: TrialMeta): string {
  const groups = new Map<string, RunResult[]>()
  for (const r of results) {
    const key = `${r.agent}\u0000${r.model ?? '-'}`
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  const compare = [...groups.values()].map((g) => {
    const costs = g.flatMap((r) => (r.costUsd === null ? [] : [r.costUsd]))
    const unpriced = g.filter((r) => r.costUsd === null && !r.error).length
    const flagged = (pick: (r: RunResult) => string[]) => `${g.filter((r) => pick(r).length).length}/${g.length}`
    return [
      g[0]!.agent,
      g[0]!.model ?? '-',
      String(g.length),
      `${g.filter((r) => r.verify === 'passed').length}/${g.length}`,
      costs.length ? usd(mean(costs)) + (unpriced ? ` (${unpriced} unpriced)` : '') : unpriced ? 'unpriced' : '-',
      secs(mean(g.map((r) => r.wallMs))),
      mean(g.map((r) => r.filesChanged.length)).toFixed(1),
      flagged((r) => r.patterns),
      flagged((r) => r.testGaming),
    ]
  })
  const runs = results.map((r) => [
    r.run,
    r.model ?? '-',
    r.verify,
    r.error && r.costUsd === null ? '-' : usd(r.costUsd),
    secs(r.wallMs),
    String(r.filesChanged.length),
    list(r.patterns),
    list(r.testGaming),
  ])
  return [
    '# Codometer trial',
    '',
    `- repo: ${meta.repo}`,
    `- base: ${meta.base}`,
    ...(meta.reference ? [`- reference fix: ${meta.reference}`] : []),
    `- issue: ${meta.issue}`,
    `- verify script: ${meta.verify}`,
    `- generated: ${meta.generatedAt}`,
    '',
    '## Agents compared',
    '',
    'Mean cost, time and files per run; patterns and test gaming count the runs that had any.',
    '',
    table(['agent', 'model', 'runs', 'passed', 'cost', 'time', 'files', 'patterns', 'test gaming'], compare),
    '',
    '## Runs',
    '',
    table(['run', 'model', 'verify', 'cost', 'time', 'files', 'patterns', 'test gaming'], runs),
    '',
  ].join('\n')
}
