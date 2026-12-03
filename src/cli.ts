#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { detectRepo } from './repo.js'
import { EventStore } from './store.js'
import { Reconciler } from './reconcile.js'
import { ClaudeTranscriptAdapter } from './adapters/claude/index.js'
import { CodexAdapter } from './adapters/codex/index.js'
import { OpencodeAdapter } from './adapters/opencode/index.js'
import { FsGitAdapter } from './adapters/fsgit.js'
import { RepoIndexer } from './index/indexer.js'
import { ArchManager } from './arch/manager.js'
import { startServer } from './server.js'
import type { Adapter } from './adapters/types.js'
import type { AgentEvent } from './types.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', default: '4666' },
    'no-open': { type: 'boolean', default: false },
    db: { type: 'string' },
    by: { type: 'string' },
    json: { type: 'boolean', default: false },
    repo: { type: 'string' },
    base: { type: 'string' },
    issue: { type: 'string' },
    verify: { type: 'string' },
    agents: { type: 'string' },
    runs: { type: 'string' },
    model: { type: 'string', multiple: true },
    reference: { type: 'string' },
    out: { type: 'string' },
    jobs: { type: 'string' },
  },
})

const COMMANDS = new Set(['install-hooks', 'uninstall-hooks', 'patterns', 'audit', 'trial'])
const command = positionals[0] && COMMANDS.has(positionals[0]) ? positionals[0] : null
const sessionArg = command === 'audit' ? positionals[1] : undefined
const dirArg = command === 'audit' ? positionals[2] : command ? positionals[1] : positionals[0]

async function runHooksCommand(cmd: string) {
  const { installHooks, uninstallHooks, pingServer } = await import('./hooks/install.js')
  const repo = detectRepo(dirArg ?? process.cwd())
  const port = parseInt(values.port ?? '4666', 10)
  if (cmd === 'install-hooks') {
    const path = installHooks(repo.root, port)
    console.log(`codometer hooks installed for Claude Code`)
    console.log(`  settings ${path}`)
    console.log(`  events   SessionStart, SessionEnd → http://127.0.0.1:${port}/api/hook`)
    const reachable = await pingServer(port)
    console.log(
      reachable
        ? `  verify   ✓ a codometer server answered on :${port}`
        : `  verify   no server on :${port} yet — hooks fail silently until \`npx codometer\` is running`
    )
    console.log(`  note     hooks load at session start; already-open Claude sessions won't pick them up`)
  } else {
    const path = uninstallHooks(repo.root)
    console.log(path ? `codometer hooks removed from ${path}` : `no hook settings found — nothing to remove`)
  }
}

async function main() {
  if (command === 'patterns') {
    const repo = detectRepo(dirArg ?? process.cwd())
    const dbPath = values.db ?? join(homedir(), '.codometer', 'data', `${repo.repoId}.db`)
    const { runPatterns } = await import('./patterns-cli.js')
    process.exitCode = runPatterns({ dbPath, repoRoot: repo.root, by: values.by, json: values.json === true })
    return
  }
  if (command === 'trial') {
    const { runTrialCommand } = await import('./trial-cli.js')
    process.exitCode = await runTrialCommand(values)
    return
  }
  if (command === 'audit') {
    const repo = detectRepo(dirArg ?? process.cwd())
    const dbPath = values.db ?? join(homedir(), '.codometer', 'data', `${repo.repoId}.db`)
    const { runAudit } = await import('./audit-cli.js')
    process.exitCode = runAudit({ dbPath, repoRoot: repo.root, sessionId: sessionArg })
    return
  }
  if (command) return runHooksCommand(command)
  const repo = detectRepo(dirArg ?? process.cwd())
  const dbPath = values.db ?? join(homedir(), '.codometer', 'data', `${repo.repoId}.db`)
  const store = new EventStore(dbPath)

  console.log(`codometer — flight recorder for coding agents`)
  console.log(`  repo    ${repo.root}${repo.isGit ? '' : ' (not a git repo)'}`)
  console.log(`  db      ${dbPath}`)

  const claude = new ClaudeTranscriptAdapter(repo.root, repo.repoId)
  const adapters: Adapter[] = []
  if (await claude.detect()) {
    adapters.push(claude)
    console.log(`  adapter claude-transcripts (${claude.transcriptDir})`)
  } else {
    console.log(`  adapter claude-transcripts: no transcripts found, will watch for new ones`)
    adapters.push(claude) // still subscribe; sessions may start later
  }
  const codex = new CodexAdapter(repo.root, repo.repoId)
  if (await codex.detect()) {
    adapters.push(codex)
    console.log(`  adapter codex-rollouts (${codex.sessionsDir})`)
  }
  const opencode = new OpencodeAdapter(repo.root, repo.repoId)
  if (await opencode.detect()) {
    adapters.push(opencode)
    console.log(`  adapter opencode-db (${opencode.databasePath})`)
  }
  const fsgit = new FsGitAdapter(repo)
  adapters.push(fsgit)
  console.log(`  adapter fs-git (watching ${repo.root})`)

  // Backfill first so live events land on a complete history.
  let backfilled = 0
  for (const a of adapters) {
    for await (const draft of a.backfill()) {
      if (store.insert(draft)) backfilled++
    }
  }
  console.log(`  backfill ${backfilled} new events (${store.counts().total} total)`)

  const indexer = new RepoIndexer(repo.root)
  const archCachePath = dbPath.endsWith('.db')
    ? `${dbPath.slice(0, -3)}.arch.json`
    : `${dbPath}.arch.json`
  const arch = new ArchManager({ cachePath: archCachePath, indexer })

  let reconciler: Reconciler | undefined
  const server = await startServer({
    store,
    repo,
    adapters: adapters.map((a) => a.id),
    port: parseInt(values.port ?? '4666', 10),
    indexer,
    arch,
    // Hook pushes route through the same reconciler as adapter events; the
    // reconciler is created just below, after the server is listening.
    onIngest: (draft) => reconciler?.push(draft),
  })
  arch.onChange = (status) => server.broadcastJson({ type: 'arch.update', status })

  // Index in the background: the event feed is useful immediately; outlines,
  // the import graph, and the layout appear when ready.
  const indexStart = Date.now()
  const indexReady = indexer.build().then(
    () => {
      const s = indexer.snapshot()
      console.log(
        `  index   ${s.fileCount} files, ${s.symbolCount} symbols, ${s.resolvedImports}/${s.importEdges} imports resolved (${Date.now() - indexStart}ms)`
      )
    },
    (err) => console.error(`  index   failed: ${err?.message ?? err}`)
  )

  const FILE_KINDS = new Set(['file.edit', 'file.write', 'file.delete', 'file.rename'])
  const onStored = (stored: AgentEvent) => {
    if (!FILE_KINDS.has(stored.kind) || typeof stored.payload.path !== 'string') return
    const path = stored.payload.path
    // After the initial build, keep the index current and annotate edits with
    // deterministic AST-diff summaries (§5) — asynchronously, off the hot path.
    void indexReady.then(async () => {
      const astSummary = await indexer.update(path)
      if (astSummary && (stored.kind === 'file.edit' || stored.kind === 'file.write')) {
        const updated = store.annotate(stored.id, { astSummary })
        if (updated) server.broadcastUpdate(updated)
      }
    })
  }

  reconciler = new Reconciler((draft) => {
    const stored = store.insert(draft)
    if (stored) {
      server.broadcast(stored as AgentEvent)
      onStored(stored as AgentEvent)
    }
  })
  const unsubs = adapters.map((a) => a.subscribe((e) => reconciler!.push(e)))

  const url = `http://localhost:${server.port}`
  console.log(`  ui      ${url}`)
  if (!values['no-open'] && process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' })

  const shutdown = () => {
    for (const u of unsubs) u()
    reconciler?.flush()
    server.close()
    store.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
