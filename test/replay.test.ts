import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { computeScene, relPath } from '../src/replay/scene.js'
import type { AgentEvent, EventKind } from '../src/types.js'

const ROOT = '/repo'
const T0 = Date.parse('2026-01-01T00:00:00Z')

let seq = 0
function ev(offsetMs: number, kind: EventKind, path: string | null, sessionId: string | null = 's1'): AgentEvent {
  seq++
  return {
    id: String(offsetMs).padStart(12, '0') + '-' + String(seq).padStart(4, '0'),
    ts: new Date(T0 + offsetMs).toISOString(),
    repoId: 'r',
    sessionId,
    agent: 'claude-code',
    source: 'transcript',
    attribution: 'agent',
    kind,
    payload: path ? { path: `${ROOT}/${path}` } : {},
  }
}

const OPTS = { repoRoot: ROOT, halfLifeMs: 60_000 }

describe('relPath', () => {
  it('relativizes absolute paths under the root and passes relative through', () => {
    assert.equal(relPath('/repo/src/a.ts', ROOT), 'src/a.ts')
    assert.equal(relPath('src/a.ts', ROOT), 'src/a.ts')
  })
  it('rejects paths outside the repo and junk', () => {
    assert.equal(relPath('/elsewhere/a.ts', ROOT), null)
    assert.equal(relPath('/repo2/a.ts', ROOT), null) // prefix but not a child
    assert.equal(relPath(42, ROOT), null)
    assert.equal(relPath('/repo', ROOT), null)
  })
})

describe('computeScene — pure replay', () => {
  it('ignores events after t', () => {
    const events = [ev(0, 'file.edit', 'a.ts'), ev(10_000, 'file.edit', 'b.ts')]
    const scene = computeScene(events, T0 + 5_000, OPTS)
    assert.ok(scene.heat.has('a.ts'))
    assert.ok(!scene.heat.has('b.ts'))
    assert.equal(scene.touched.get('b.ts'), undefined)
  })

  it('is deterministic and does not mutate its input', () => {
    const events = [
      ev(0, 'file.edit', 'a.ts'),
      ev(1_000, 'file.read', 'b.ts'),
      ev(2_000, 'file.write', 'c.ts', 's2'),
    ]
    const frozen = JSON.stringify(events)
    const s1 = computeScene(events, T0 + 3_000, OPTS)
    const s2 = computeScene(events, T0 + 3_000, OPTS)
    assert.deepEqual([...s1.heat], [...s2.heat])
    assert.deepEqual(s1.sessions, s2.sessions)
    assert.equal(JSON.stringify(events), frozen)
  })

  it('scrub equals live: state at t is a pure function of events ≤ t', () => {
    // Simulate "live" (events arriving over time) vs "scrub back to t":
    // computing at t with the full log must equal computing at t with only
    // the events that existed at t.
    const all = [
      ev(0, 'file.edit', 'a.ts'),
      ev(30_000, 'file.read', 'b.ts'),
      ev(60_000, 'file.edit', 'a.ts'),
      ev(90_000, 'file.write', 'c.ts', 's2'),
    ]
    const t = T0 + 45_000
    const atT = all.filter((e) => Date.parse(e.ts) <= t)
    const scrubbed = computeScene(all, t, OPTS)
    const live = computeScene(atT, t, OPTS)
    assert.deepEqual([...scrubbed.heat], [...live.heat])
    assert.deepEqual(scrubbed.sessions, live.sessions)
    assert.deepEqual(scrubbed.recent, live.recent)
  })

  it('heat decays exponentially: halves per half-life', () => {
    const events = [ev(0, 'file.edit', 'a.ts')]
    const h0 = computeScene(events, T0, OPTS).heat.get('a.ts')!
    const h1 = computeScene(events, T0 + 60_000, OPTS).heat.get('a.ts')!
    const h2 = computeScene(events, T0 + 120_000, OPTS).heat.get('a.ts')!
    assert.equal(h0, 1)
    assert.ok(Math.abs(h1 - 0.5) < 1e-9)
    assert.ok(Math.abs(h2 - 0.25) < 1e-9)
  })

  it('cold events keep counting toward churn but not heat', () => {
    const events = [ev(0, 'file.edit', 'a.ts'), ev(1_000, 'file.edit', 'a.ts')]
    const scene = computeScene(events, T0 + 60_000 * 13, OPTS)
    assert.equal(scene.touched.get('a.ts'), 2)
    assert.ok(!scene.heat.has('a.ts'))
  })

  it('reads weigh less than edits', () => {
    const events = [ev(0, 'file.read', 'r.ts'), ev(0, 'file.edit', 'e.ts')]
    const scene = computeScene(events, T0, OPTS)
    assert.ok(scene.heat.get('r.ts')! < scene.heat.get('e.ts')!)
  })

  it('tracks per-session cursor and collapses consecutive same-file trail points', () => {
    const events = [
      ev(0, 'file.read', 'a.ts'),
      ev(1_000, 'file.edit', 'a.ts'),
      ev(2_000, 'file.edit', 'b.ts'),
    ]
    const scene = computeScene(events, T0 + 3_000, OPTS)
    const s = scene.sessions[0]!
    assert.equal(s.cursorPath, 'b.ts')
    assert.deepEqual(
      s.trail.map((p) => p.path),
      ['a.ts', 'b.ts']
    )
    assert.equal(s.trail[0]!.kind, 'file.edit') // collapsed point keeps latest kind
  })

  it('marks sessions inactive after the idle window', () => {
    const events = [ev(0, 'file.edit', 'a.ts')]
    const soon = computeScene(events, T0 + 60_000, { ...OPTS, sessionIdleMs: 300_000 })
    const later = computeScene(events, T0 + 600_000, { ...OPTS, sessionIdleMs: 300_000 })
    assert.equal(soon.sessions[0]!.active, true)
    assert.equal(later.sessions[0]!.active, false)
  })

  it('attributes a file to the session contributing the most recent heat', () => {
    const events = [
      ev(0, 'file.edit', 'a.ts', 's1'),
      ev(50_000, 'file.edit', 'a.ts', 's2'), // fresher → more heat at t
    ]
    const scene = computeScene(events, T0 + 55_000, OPTS)
    assert.equal(scene.hotSession.get('a.ts'), 's2')
  })

  it('drops events with paths outside the repo', () => {
    const outside: AgentEvent = { ...ev(0, 'file.edit', 'x'), payload: { path: '/etc/passwd' } }
    const scene = computeScene([outside], T0, OPTS)
    assert.equal(scene.heat.size, 0)
    assert.equal(scene.touched.size, 0)
  })

  it('exposes the last N events at or before t for the ticker', () => {
    const events = Array.from({ length: 20 }, (_, i) => ev(i * 1_000, 'file.read', `f${i}.ts`))
    const scene = computeScene(events, T0 + 9_500, { ...OPTS, recentCount: 3 })
    assert.deepEqual(
      scene.recent.map((e) => e.payload.path),
      ['/repo/f7.ts', '/repo/f8.ts', '/repo/f9.ts']
    )
  })
})
