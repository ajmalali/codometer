import { resolve } from 'node:path'
import { TRIAL_AGENTS, runTrial, TrialError } from './trial/run.js'

export interface TrialArgs {
  repo?: string
  base?: string
  issue?: string
  verify?: string
  agents?: string
  runs?: string
  model?: string[]
  reference?: string
  out?: string
  jobs?: string
  db?: string
}

const positive = (name: string, v: string | undefined, dflt: number): number => {
  const n = v === undefined ? dflt : Number(v)
  if (!Number.isInteger(n) || n < 1) throw new TrialError(`--${name} must be a positive whole number, got "${v}"`)
  return n
}

/** `codometer trial`: run agents on one issue in clean worktrees and grade each with the verify script. */
export async function runTrialCommand(a: TrialArgs): Promise<number> {
  try {
    for (const k of ['repo', 'base', 'issue', 'verify'] as const) if (!a[k]) throw new TrialError(`--${k} is required`)
    const agents = (a.agents ?? 'claude-code').split(',').map((s) => s.trim())
    for (const g of agents) if (!TRIAL_AGENTS.includes(g)) throw new TrialError(`unknown agent "${g}" — choose from ${TRIAL_AGENTS.join(', ')}`)
    const models: Record<string, string> = {}
    for (const m of a.model ?? []) {
      const eq = m.indexOf('=')
      const agent = m.slice(0, eq)
      if (eq < 1 || eq === m.length - 1 || !TRIAL_AGENTS.includes(agent)) throw new TrialError(`--model must be <agent>=<model> for ${TRIAL_AGENTS.join(', ')}, got "${m}"`)
      models[agent] = m.slice(eq + 1)
    }
    const outDir = resolve(a.out ?? `codometer-trial-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`)
    const results = await runTrial({
      repo: a.repo!,
      base: a.base!,
      reference: a.reference,
      issueFile: resolve(a.issue!),
      verifyScript: resolve(a.verify!),
      agents,
      runs: positive('runs', a.runs, 1),
      models,
      jobs: positive('jobs', a.jobs, 1),
      outDir,
      dbPath: a.db,
      log: console.log,
    })
    const passed = results.filter((r) => r.verify === 'passed').length
    console.log(`${passed}/${results.length} runs passed — report ${outDir}/report.md`)
    return 0
  } catch (err) {
    if (!(err instanceof TrialError)) throw err
    console.error(`trial: ${err.message}`)
    return 1
  }
}
