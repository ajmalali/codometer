import type { AgentEvent } from '../types.js'
import { relPath } from '../replay/scene.js'
import { classifyCommand } from './classify.js'
import { gamingFlags, isTestPath, type GamingFlag } from './gaming.js'

/**
 * Wasted-move patterns: named, deterministic findings in one session's event
 * log, plus the session's outcome. Like the analytics fold this is a pure
 * function of the events — no LLM, no I/O — so scrubbing the timeline and
 * the CLI see exactly the same hits.
 */

export type PatternKind = 'thrash' | 'repeat-failed-edit' | 'flip-flop' | 'reread' | 'abandoned'

export const PATTERN_KINDS: readonly PatternKind[] = ['thrash', 'repeat-failed-edit', 'flip-flop', 'reread', 'abandoned']

/** Result of the session's last test command; 'none' when it never ran one (or never saw its result). */
export type Outcome = 'pass' | 'fail' | 'none'

export interface PatternHit {
  kind: PatternKind
  /** When the hit fired: the timestamp of the last event that caused it. */
  ts: number
  path: string | null
  /** The events that caused it, in log order. */
  eventIds: string[]
  message: string
}

export interface SessionPatterns {
  sessionId: string
  agent: string
  /** The model with the most output tokens in the session; null without api.usage events. */
  model: string | null
  outcome: Outcome
  patterns: PatternHit[]
  /** Test files weakened after a failing test run (see gaming.ts). */
  gaming: GamingFlag[]
}

export interface PatternOpts {
  /** Absolute repo root, used to relativize absolute event paths. */
  repoRoot: string
  /** Reads of one file with no edit to it in between that count as a reread. Default 5. */
  rereadCount?: number
}

const CHANGE_KINDS = new Set(['file.edit', 'file.write', 'file.delete', 'file.rename'])

/** One contiguous run of removed/added lines in a diff, with context lines dropped. */
interface Group {
  removed: string
  added: string
}

interface EditRec {
  id: string
  idx: number
  ts: number
}

interface CommandRec {
  toolUseId: string | null
  isTest: boolean
  outcome: 'pass' | 'fail' | 'unknown'
  runId: string
  runIdx: number
  runTs: number
  resultId: string | null
  /** A file changed after this command ran. */
  editedAfter: boolean
}

interface Fold {
  agent: string
  outputByModel: Map<string, number>
  commands: CommandRec[]
  /** path + removed + added → the events that applied exactly that edit. */
  applied: Map<string, { path: string; edits: EditRec[] }>
  /** path → earlier edit groups, for flip-flop matching. */
  groupsByPath: Map<string, (Group & EditRec)[]>
  /** path → reads since the last change to it. */
  readRun: Map<string, { ids: string[]; hit: PatternHit | null }>
  hits: PatternHit[]
  /** A test command has failed in this session. */
  testFailed: boolean
  gaming: GamingFlag[]
}

export function computePatterns(events: readonly AgentEvent[], opts: PatternOpts): SessionPatterns[] {
  const rereadCount = opts.rereadCount ?? 5
  const folds = new Map<string, Fold>()

  events.forEach((e, idx) => {
    const ts = Date.parse(e.ts)
    if (!e.sessionId || !Number.isFinite(ts)) return
    let f = folds.get(e.sessionId)
    if (!f) {
      f = {
        agent: e.agent,
        outputByModel: new Map(),
        commands: [],
        applied: new Map(),
        groupsByPath: new Map(),
        readRun: new Map(),
        hits: [],
        testFailed: false,
        gaming: [],
      }
      folds.set(e.sessionId, f)
    }
    const path = relPath(e.payload.path, opts.repoRoot)

    if (CHANGE_KINDS.has(e.kind)) {
      for (const c of f.commands) c.editedAfter = true
      if (path) f.readRun.delete(path)
      const from = relPath(e.payload.from, opts.repoRoot)
      if (from) f.readRun.delete(from)
    }

    if (f.testFailed && path) {
      const from = relPath(e.payload.from, opts.repoRoot)
      if (isTestPath(path) || (from && isTestPath(from))) f.gaming.push(...gamingFlags(e, path, ts, from))
    }

    switch (e.kind) {
      case 'file.read': {
        if (!path) break
        let run = f.readRun.get(path)
        if (!run) f.readRun.set(path, (run = { ids: [], hit: null }))
        run.ids.push(e.id)
        if (run.ids.length < rereadCount) break
        const message = `${path} read ${run.ids.length}× with no edit to it in between`
        if (run.hit) Object.assign(run.hit, { ts, eventIds: [...run.ids], message })
        else {
          run.hit = { kind: 'reread', ts, path, eventIds: [...run.ids], message }
          f.hits.push(run.hit)
        }
        break
      }

      case 'file.edit': {
        if (!path) break
        const rec: EditRec = { id: e.id, idx, ts }
        const groups = editGroups(e.payload)
        const earlier = f.groupsByPath.get(path) ?? []
        for (const g of groups) {
          // Flip-flop: this group removes exactly what an earlier one added and adds back what it removed.
          const undone = earlier.find((p) => p.removed === g.added && p.added === g.removed)
          if (undone)
            f.hits.push({
              kind: 'flip-flop',
              ts,
              path,
              eventIds: [undone.id, e.id],
              message: `${path} — an edit was undone by a later edit to the same lines`,
            })
          const key = `${path}\0${g.removed}\0${g.added}`
          const seen = f.applied.get(key) ?? { path, edits: [] }
          if (seen.edits.at(-1)?.id !== e.id) seen.edits.push(rec)
          f.applied.set(key, seen)
        }
        f.groupsByPath.set(path, [...earlier, ...groups.map((g) => ({ ...g, ...rec }))])
        break
      }

      case 'command.run': {
        const command = typeof e.payload.command === 'string' ? e.payload.command : ''
        f.commands.push({
          toolUseId: typeof e.payload.toolUseId === 'string' ? e.payload.toolUseId : null,
          isTest: classifyCommand(command) === 'test',
          outcome: 'unknown',
          runId: e.id,
          runIdx: idx,
          runTs: ts,
          resultId: null,
          editedAfter: false,
        })
        break
      }

      case 'command.result': {
        // Same pairing as the analytics fold: by toolUseId, else the oldest unanswered run.
        const id = typeof e.payload.toolUseId === 'string' ? e.payload.toolUseId : null
        const cmd = f.commands.find((c) => c.resultId === null && (id === null || c.toolUseId === id))
        if (!cmd) break
        cmd.resultId = e.id
        if (e.payload.interrupted === true || e.payload.ok === false) cmd.outcome = 'fail'
        else if (e.payload.ok === true) cmd.outcome = 'pass'
        if (cmd.isTest && cmd.outcome === 'fail') f.testFailed = true
        break
      }

      case 'api.usage': {
        const model = e.payload.model
        const out = e.payload.outputTokens
        if (typeof model === 'string')
          f.outputByModel.set(model, (f.outputByModel.get(model) ?? 0) + (typeof out === 'number' && Number.isFinite(out) ? out : 0))
        break
      }
    }
  })

  const out: SessionPatterns[] = []
  for (const [sessionId, f] of folds) {
    const lastTest = f.commands.filter((c) => c.isTest).at(-1)
    const outcome: Outcome = lastTest?.outcome === 'pass' ? 'pass' : lastTest?.outcome === 'fail' ? 'fail' : 'none'

    if (lastTest?.outcome === 'fail') {
      for (const { path, edits } of f.applied.values()) {
        if (edits.length < 2 || edits[0]!.idx >= lastTest.runIdx) continue
        f.hits.push({
          kind: 'repeat-failed-edit',
          ts: edits.at(-1)!.ts,
          path,
          eventIds: [...edits.map((x) => x.id), lastTest.runId],
          message: `${path} — the same edit was applied ${edits.length}× and the last test run failed`,
        })
      }
    }

    const last = f.commands.at(-1)
    if (last?.outcome === 'fail' && !last.editedAfter)
      f.hits.push({
        kind: 'abandoned',
        ts: last.runTs,
        path: null,
        eventIds: last.resultId ? [last.runId, last.resultId] : [last.runId],
        message: 'the last command failed and no edit followed it',
      })

    f.hits.sort((a, b) => a.ts - b.ts || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
    out.push({ sessionId, agent: f.agent, model: topModel(f.outputByModel), outcome, patterns: f.hits, gaming: f.gaming })
  }
  return out
}

function topModel(outputByModel: ReadonlyMap<string, number>): string | null {
  let best: string | null = null
  for (const [m, n] of outputByModel)
    if (best === null || n > outputByModel.get(best)! || (n === outputByModel.get(best) && m < best)) best = m
  return best
}

/**
 * Removed/added line groups of an edit. Claude Code carries `hunks`
 * (structuredPatch); Codex and opencode carry a `unifiedDiff` string.
 * Events with neither (writes, opencode patches) have no groups.
 */
function editGroups(payload: Record<string, unknown>): Group[] {
  const out: Group[] = []
  let rem: string[] = []
  let add: string[] = []
  const flush = () => {
    const g = { removed: rem.join('\n'), added: add.join('\n') }
    if (g.removed !== g.added) out.push(g)
    rem = []
    add = []
  }
  const feed = (line: string) => {
    if (line[0] === '-') rem.push(line.slice(1))
    else if (line[0] === '+') add.push(line.slice(1))
    else if (line[0] !== '\\') flush() // context, or a hunk boundary
  }
  if (Array.isArray(payload.hunks)) {
    for (const h of payload.hunks) {
      for (const l of Array.isArray(h?.lines) ? h.lines : []) if (typeof l === 'string') feed(l)
      flush()
    }
  } else if (typeof payload.unifiedDiff === 'string') {
    let inHunk = false // lines before the first @@ are file headers (`--- a/x`), not edits
    for (const l of payload.unifiedDiff.split('\n')) {
      if (l.startsWith('@@')) {
        flush()
        inHunk = true
      } else if (inHunk) feed(l)
    }
    flush()
  }
  return out
}

// ---- aggregation ----------------------------------------------------------

export type SplitBy = 'agent' | 'model'

export interface RateCell {
  /** Sessions in this outcome group. */
  sessions: number
  /** Of those, sessions with at least one hit of the pattern. */
  withPattern: number
  /** withPattern / sessions; null when the group is empty. */
  rate: number | null
}

export interface PatternRow {
  pattern: PatternKind
  pass: RateCell
  fail: RateCell
  none: RateCell
}

export interface PatternGroup {
  /** Agent or model name; null when not split. */
  group: string | null
  sessions: Record<Outcome, number>
  rows: PatternRow[]
  /** Sessions with at least one test-gaming flag, by outcome. */
  testGaming: Record<Outcome, RateCell>
}

/** Per-pattern session rates by outcome, optionally split by agent or model. */
export function patternTable(list: readonly SessionPatterns[], by?: SplitBy): PatternGroup[] {
  const groups = new Map<string | null, SessionPatterns[]>()
  for (const s of list) {
    const key = by === 'agent' ? s.agent : by === 'model' ? (s.model ?? 'unknown') : null
    groups.set(key, [...(groups.get(key) ?? []), s])
  }
  return [...groups]
    .sort(([a], [b]) => (a ?? '').localeCompare(b ?? ''))
    .map(([group, members]) => {
      const cell = (outcome: Outcome, has: (s: SessionPatterns) => boolean): RateCell => {
        const inGroup = members.filter((s) => s.outcome === outcome)
        const withPattern = inGroup.filter(has).length
        return { sessions: inGroup.length, withPattern, rate: inGroup.length ? withPattern / inGroup.length : null }
      }
      const kindCell = (outcome: Outcome, kind: PatternKind) => cell(outcome, (s) => s.patterns.some((p) => p.kind === kind))
      const gamed = (outcome: Outcome) => cell(outcome, (s) => s.gaming.length > 0)
      return {
        group,
        sessions: {
          pass: members.filter((s) => s.outcome === 'pass').length,
          fail: members.filter((s) => s.outcome === 'fail').length,
          none: members.filter((s) => s.outcome === 'none').length,
        },
        rows: PATTERN_KINDS.map((pattern) => ({
          pattern,
          pass: kindCell('pass', pattern),
          fail: kindCell('fail', pattern),
          none: kindCell('none', pattern),
        })),
        testGaming: { pass: gamed('pass'), fail: gamed('fail'), none: gamed('none') },
      }
    })
}
