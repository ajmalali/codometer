import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import { existsSync, readFileSync } from 'node:fs'
import { WebSocketServer, WebSocket } from 'ws'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EventStore } from './store.js'
import type { AgentEvent, DraftEvent } from './types.js'
import { hookToEvent } from './hooks/ingest.js'
import type { RepoInfo } from './repo.js'
import type { RepoIndexer } from './index/indexer.js'
import type { ArchManager } from './arch/manager.js'
import { computeAnalytics, centralityFromImports, type AnalyticsOpts } from './analytics/analytics.js'
import { renderReport } from './analytics/report.js'

export interface ServerHandle {
  port: number
  broadcast: (e: AgentEvent) => void
  /** Push an updated version of an already-broadcast event (async annotations). */
  broadcastUpdate: (e: AgentEvent) => void
  /** Push an arbitrary non-event message (e.g. arch.update) to all sockets. */
  broadcastJson: (msg: object) => void
  close: () => void
}

export function startServer(opts: {
  store: EventStore
  repo: RepoInfo
  adapters: string[]
  port: number
  indexer?: RepoIndexer
  arch?: ArchManager
  /** Live-ingest path for pushed events (Claude hooks). Routed through the
   * same reconciler as adapter events by the CLI. */
  onIngest?: (draft: DraftEvent) => void
}): Promise<ServerHandle> {
  const app = new Hono()

  app.post('/api/hook', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: 'invalid JSON' }, 400)
    }
    const draft = hookToEvent(body, opts.repo.repoId)
    if (draft && opts.onIngest) opts.onIngest(draft)
    return c.json({ ok: true, stored: draft !== null })
  })

  app.get('/api/meta', (c) =>
    c.json({
      repoRoot: opts.repo.root,
      repoId: opts.repo.repoId,
      isGit: opts.repo.isGit,
      adapters: opts.adapters,
      counts: opts.store.counts(),
    })
  )

  app.get('/api/events', (c) => {
    const events = opts.store.list({
      limit: intParam(c.req.query('limit'), 1000),
      afterId: c.req.query('after') ?? undefined,
      sessionId: c.req.query('session') ?? undefined,
    })
    return c.json({ events })
  })

  app.get('/api/index', (c) => {
    if (!opts.indexer) return c.json({ status: 'disabled' }, 503)
    return c.json(opts.indexer.snapshot())
  })

  app.get('/api/index/files', (c) => {
    if (!opts.indexer) return c.json({ files: [] }, 503)
    return c.json({ files: opts.indexer.fileList() })
  })

  app.get('/api/index/outline', (c) => {
    if (!opts.indexer) return c.json({ outline: null }, 503)
    const path = c.req.query('path')
    if (!path) return c.json({ error: 'path query param required' }, 400)
    return c.json({ outline: opts.indexer.outline(path) })
  })

  app.get('/api/index/imports', (c) => {
    if (!opts.indexer) return c.json({ imports: [] }, 503)
    return c.json({ imports: opts.indexer.imports() })
  })

  app.get('/api/index/calls', (c) => {
    if (!opts.indexer) return c.json({ out: [], in: [] }, 503)
    const path = c.req.query('path')
    if (!path) return c.json({ error: 'path query param required' }, 400)
    return c.json({ out: opts.indexer.calls(path) ?? [], in: opts.indexer.callsInto(path) })
  })

  app.get('/api/arch', (c) => {
    if (!opts.arch) return c.json({ state: 'none' }, 503)
    return c.json(opts.arch.status())
  })

  app.post('/api/arch/generate', async (c) => {
    if (!opts.arch) return c.json({ state: 'none' }, 503)
    let body: { model?: unknown; force?: unknown } = {}
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      /* empty body is fine */
    }
    return c.json(
      opts.arch.generate({
        ...(typeof body.model === 'string' ? { model: body.model } : {}),
        force: body.force === true,
      })
    )
  })

  app.get('/api/layout', (c) => {
    if (!opts.indexer) return c.json({ nodes: [] }, 503)
    const scope = c.req.query('scope') === 'all' ? 'all' : 'relevant'
    return c.json({ status: opts.indexer.status, nodes: opts.indexer.layout(scope) })
  })

  const analyticsOpts = (): AnalyticsOpts => {
    const base: AnalyticsOpts = { repoRoot: opts.repo.root }
    if (opts.indexer?.status === 'ready') {
      const files = opts.indexer.fileList().map((f) => f.path)
      base.centrality = centralityFromImports(opts.indexer.imports(), files)
      base.fileCount = files.length
    }
    return base
  }

  app.get('/api/analytics', (c) => {
    const t = intParam(c.req.query('t'), Date.now())
    return c.json(computeAnalytics(opts.store.all(), t, analyticsOpts()))
  })

  app.get('/api/report', (c) => {
    const sessionId = c.req.query('session')
    if (!sessionId) return c.json({ error: 'session query param required' }, 400)
    const analytics = computeAnalytics(opts.store.all(), Date.now(), analyticsOpts())
    const session = analytics.sessions.find((s) => s.sessionId === sessionId)
    if (!session) return c.json({ error: 'unknown session' }, 404)
    const md = renderReport({
      session,
      analytics,
      events: opts.store.all({ sessionId }),
      repoRoot: opts.repo.root,
      generatedAt: new Date().toISOString(),
    })
    return c.body(md, 200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="codometer-${sessionId.slice(0, 8)}.md"`,
    })
  })

  serveUi(app)

  const sockets = new Set<WebSocket>()

  return new Promise((resolve) => {
    const server: ServerType = serve({ fetch: app.fetch, port: opts.port }, (info) => {
      resolve({
        port: info.port,
        broadcast: (e) => {
          const msg = JSON.stringify({ type: 'event', event: e })
          for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.send(msg)
        },
        broadcastUpdate: (e) => {
          const msg = JSON.stringify({ type: 'event.update', event: e })
          for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.send(msg)
        },
        broadcastJson: (obj) => {
          const msg = JSON.stringify(obj)
          for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.send(msg)
        },
        close: () => {
          for (const ws of sockets) ws.close()
          wss.close()
          server.close()
        },
      })
    })
    const wss = new WebSocketServer({ server: server as import('node:http').Server, path: '/ws' })
    wss.on('connection', (ws) => {
      sockets.add(ws)
      ws.on('close', () => sockets.delete(ws))
    })
  })
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

/**
 * Serve the Vite-built UI. In the published bundle `cli.js` sits next to
 * `ui/` inside dist; when running from source via tsx, the build lives at
 * `../dist/ui`. Files are cached in memory — the whole UI is a few hundred KB.
 */
function serveUi(app: Hono): void {
  const here = dirname(fileURLToPath(import.meta.url))
  const uiDir = [join(here, 'ui'), join(here, '..', 'dist', 'ui')].find((d) =>
    existsSync(join(d, 'index.html'))
  )
  const cache = new Map<string, { body: Buffer; type: string }>()

  app.get('*', (c) => {
    if (!uiDir) {
      return c.html(
        '<!doctype html><body style="font:14px monospace;padding:2em;background:#0d1117;color:#e6edf3">codometer UI is not built — run <b>npm run build</b> first.</body>',
        503
      )
    }
    const reqPath = c.req.path === '/' ? '/index.html' : c.req.path
    const safe = normalize(reqPath).replace(/^(\.\.[/\\])+/, '')
    const type = MIME[extname(safe)]
    if (!type) return c.notFound()
    let entry = cache.get(safe)
    if (!entry) {
      const file = join(uiDir, safe)
      if (!file.startsWith(uiDir) || !existsSync(file)) return c.notFound()
      entry = { body: readFileSync(file), type }
      cache.set(safe, entry)
    }
    return c.body(new Uint8Array(entry.body), 200, { 'Content-Type': entry.type })
  })
}

function intParam(v: string | undefined, dflt: number): number {
  const n = v ? parseInt(v, 10) : NaN
  return Number.isFinite(n) && n > 0 ? n : dflt
}
