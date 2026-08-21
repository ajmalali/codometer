# Codometer — Product & Technical Plan (v1)

> Working name taken from this directory; open to change. Status: **M1–M5 implemented and verified; npm publish pending owner sign-off.** Last updated 2026-08-21.
> Published artifact of this plan: https://claude.ai/code/artifact/71829995-781f-4651-8b2e-30525a30c59f (pass this URL to the Artifact tool to update it rather than creating a new one).

## 1. Vision

A standalone `npx` tool that acts as a **flight recorder and live map for coding agents**. It runs a local server, deterministically ingests what an agent (Claude Code first) is doing to a codebase — every read, edit, command, token — and renders it on a stable spatial map of the repository with a scrubbable timeline. No LLM calls, no cloud, no auth. One command:

```
npx codometer
```

The core question it answers: *"What did the agent actually do to my codebase — and is it doing something right now I should care about?"*

## 2. Design principles (evidence-backed)

Each principle traces to a survivor or a corpse in the prior-art research (see §13 links):

1. **Local-first, zero-config, npx.** ccusage won on "npx + read local files + no auth". CodeSee — the best-funded attempt at "code map + activity overlay" — died largely on cloud onboarding friction. Codometer never sends data anywhere; explicit no-egress guarantee.
2. **Language-shallow, deterministic indexing.** Sourcetrail died maintaining deep per-language semantic indexing. We stop at: file tree, tree-sitter symbol outlines, import graphs, AST-level change descriptions. **No call graphs. No LLM calls, ever.**
3. **Every view attached to a decision.** Pure-viz tools (Gource, CodeFlower, GitHub repo-visualization) decayed into screensavers. CodeScene is the category's only commercial survivor because every map answers "what do I do next?" Our analytics (blast radius, thrash alerts, edited-but-never-read, unattributed changes) are first-class, not garnish.
4. **Stable layout carries the information; 3D is presentation.** The CodeCity controlled study showed 3D helps only on big-picture/monitoring tasks — exactly our use case — and fails on detail tasks. So: deterministic circle-pack base layout (stable across sessions → users build spatial memory), 2.5D presentation with orbit camera, and all detail work (diffs, logs) in flat 2D panels.
5. **Audit-first architecture.** People don't babysit autonomous agents; they come back and ask "what happened?" The event log + replay is the core; the live view is the same renderer pointed at `t = now`.

## 3. Decisions locked

| Decision | Choice |
|---|---|
| Primary mode | Audit/replay-first; live mode falls out of the same event log |
| v1 agents | Claude Code first-class (transcripts + optional hooks); universal FS/git layer for everything else; Codex CLI and opencode adapters next |
| Rendering | 2.5D stable circle-pack "city" from the start (three.js / react-three-fiber); renderer is a pure function of `(index, events, t)` |
| Multi-session | Yes, from day one (parallel agents/worktrees are the norm) |
| Scale target | Great at 5k–20k files; graceful directory aggregation beyond; monorepo scale is post-v1 |
| LLM usage | None, ever. Deterministic only |

## 4. Architecture

```
┌─────────────────────────── adapters (ingest) ───────────────────────────┐
│ Tier 1: Claude transcripts tailer   ~/.claude/projects/<cwd>/*.jsonl    │
│ Tier 1 (optional): Claude hooks     http push → localhost              │
│ Tier 0: FS watcher (chokidar) + git plumbing (status/diff/refs)        │
│ Later:  Codex rollouts · opencode SSE · Gemini outfile · Copilot jsonl │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   ▼  normalize + reconcile + attribute
                        ┌─────────────────────┐
                        │  Event log (SQLite)  │  append-only AgentEvents
                        └──────────┬──────────┘
              ┌────────────────────┼───────────────────┐
              ▼                    ▼                   ▼
      ┌──────────────┐    ┌───────────────┐    ┌──────────────┐
      │ Repo indexer  │    │  Analytics    │    │  Server      │
      │ tree-sitter,  │    │  blast radius,│    │  Hono + WS   │
      │ import graph, │    │  thrash, cost │    │  static UI   │
      │ layout engine │    └───────────────┘    └──────┬───────┘
      └──────────────┘                                 ▼
                                          Browser: R3F map + timeline
                                          render(index, events, t)
```

- **CLI** (`npx codometer`): starts server, opens browser, auto-detects repo root + available adapters, prints what it found.
- **Everything derives from the event log.** Replay = iterate events to time `t`. Live = `t` advances with the tail. Analytics = fold over events. This makes sessions exportable/shareable artifacts (the "flight recorder" file).

## 5. Normalized event schema (draft)

```ts
type AgentEvent = {
  id: string                      // ulid, monotonic
  ts: string                      // ISO-8601
  repoId: string                  // git common-dir identity (worktrees share it)
  sessionId: string | null        // adapter session; null for raw FS events
  agent: 'claude-code' | 'codex' | 'opencode' | 'gemini' | 'copilot' | 'unknown'
  source: 'transcript' | 'hook' | 'sse' | 'fs' | 'git'
  attribution: 'agent' | 'human' | 'unknown'
  kind:
    | 'session.start' | 'session.end'
    | 'prompt'                    // user prompt (length only by default; text opt-in)
    | 'file.read' | 'file.edit' | 'file.write' | 'file.delete' | 'file.rename'
    | 'command.run' | 'command.result'
    | 'commit' | 'branch.switch'
    | 'api.usage'                 // per-request tokens; cost computed from price table
    | 'subagent.start' | 'subagent.end'
  payload: Record<string, unknown> // typed per kind, see below
}
```

Key payloads:
- `file.edit`: `{ path, hunks }` — hunks come straight from Claude's `toolUseResult.structuredPatch`; the indexer asynchronously annotates an `astSummary` ("function `handleAuth` added; signature of `retry` changed") via tree-sitter diff.
- `command.run` / `command.result`: `{ command, exitCode, durationMs }`; known test/build runners get a deterministic `classification: 'test' | 'build' | 'lint' | ...` by command-pattern match.
- `api.usage`: `{ model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd }` — cost from a bundled, updatable price table, always labeled "estimated".

**Reconciliation & attribution:** FS events are matched against adapter events (same path, ±2s window) and deduped; the adapter event wins. Unmatched FS changes become `attribution: 'human' | 'unknown'` — surfacing changes the agent *didn't* report is itself a feature.

## 6. Adapter contract

```ts
interface Adapter {
  id: string
  detect(repoRoot: string): Promise<boolean>          // agent present/active?
  backfill(): AsyncIterable<AgentEvent>               // historical sessions
  subscribe(onEvent: (e: AgentEvent) => void): () => void  // live tail
}
```

**Tier 1 — Claude Code (v1):**
- Primary: tail `~/.claude/projects/<munged-cwd>/*.jsonl` (chokidar on the dir; new file = new session). Verified to contain full tool inputs (`file_path`, `old_string`/`new_string`, commands), `structuredPatch` diffs, stdout/stderr, per-request `usage`, `isSidechain` subagent markers. Zero-config — no env vars, no opt-in.
- Optional enhancement: `codometer install-hooks` writes a merged `hooks` block (PostToolUse/SessionStart/Stop, `type: "http"` → localhost) into `~/.claude/settings.json` for zero-latency push. Never required; never blocking (observe-only, `async: true`).
- OTel: **dropped from v1.** Opt-in friction, batched, no diffs; its only unique value (USD cost) we compute ourselves.

**Tier 0 — universal (v1):** chokidar on repo root (ignore `.git/`, `node_modules/`, respect `.gitignore`); watch `.git/HEAD`, `.git/refs/heads/*`, `.git/index` for commits/branches/staging; `git status --porcelain=v2 -z` + `git diff` for content. Gives "what changed" for *any* agent or human; cannot see reads, intent, or commands.

**Post-v1 adapters, in order:** Codex CLI (`~/.codex/sessions/**/rollout-*.jsonl`, tailable like Claude's), opencode (`GET /event` SSE stream — friendliest integration), Gemini CLI (`GEMINI_TELEMETRY_OUTFILE`), Copilot CLI (`~/.copilot/session-state/<id>/events.jsonl`). Cursor CLI deferred (hooks reported unreliable in CLI mode).

All third-party schemas are undocumented/unstable → parse defensively, ignore unknown line types, keep a fixture corpus per agent version.

## 7. Deterministic indexing (scope-fenced)

**In:** file tree + sizes + language detection; per-file symbol outlines (functions/classes) via web-tree-sitter (bundled WASM grammars: TS/TSX/JS, Python, Go, Rust, Java to start); import/module dependency graph via tree-sitter queries; AST-level change summaries (difftastic-style, powers the "smart" audit feed without an LLM); incremental re-index on file change.

**Out (explicitly):** call graphs, type resolution, cross-language linking, whole-program analysis. Files in unsupported languages degrade gracefully to file-level granularity.

## 8. Visualization spec

- **Base layout:** deterministic circle-pack of the directory tree (the layout people already read, per GitHub repo-visualization). Position seeded by path hash; renames inherit position via git rename detection. **Stability is a tested invariant** — same repo, same layout, every session.
  - *Revised 2026-08-21 (owner request):* squarified **treemap** replaces the circle-pack — files/dirs are rectangles that tile their parent (`src/layout/treemap.ts`); same determinism + name-sorted-sibling invariants (the "subtree arrangement independent of the rest of the repo" invariant was dropped — treemaps trade it for space efficiency). The scanner now honors nested `.gitignore`s and `.git/info/exclude` and flags hidden (dot) + git-ignored files; the map shows only relevant files by default with a UI toggle for the rest (`/api/layout?scope=`). Folders are color-categorized deterministically (source/tests/docs/config/assets/scripts/data/vendor/other — `src/layout/categories.ts`, no LLM, palette CVD-validated against the map surface). A VSCode-style file tree panel (left) selects and flies the camera to any file/dir.
- **Presentation:** 2.5D "city" in react-three-fiber — files as extruded discs/blocks (height = size or churn), orbitable camera, depth as flourish. Instanced meshes + LOD; directories collapse to aggregates beyond a zoom/size threshold.
- **Activity overlays (the novel part):** agent cursor moving between files (read = cool pulse, edit = warm glow), heat that accumulates and decays, session trails (read→edit→test loops drawn as fading paths), per-agent color for parallel sessions.
- **Timeline:** scrubber with session boundaries, commits, test outcomes, and alert markers. Scrub = replay. Live = playhead pinned to now.
- **Detail views are flat:** click a file → 2D side panel with the diff (from `structuredPatch`), AST change summary, event history. Never render text in 3D.
- **Session report:** exportable summary (blast radius, files touched, diffs, cost, alerts) — the shareable audit artifact.

## 9. Analytics & alerts (each tied to a decision)

| Metric | Decision it serves |
|---|---|
| **Blast radius** — % files/modules touched, weighted by import centrality | "How carefully do I need to review this session?" |
| **Thrash detection** — same file/symbol edited N times in a window | "The agent is stuck in a loop — interrupt it." (Live alert; the thing that makes live mode actionable) |
| **Edited-but-never-read** — `file.edit` with no prior `file.read` in session | "It changed code it never looked at — review that file first." |
| **Unattributed changes** — FS change with no agent event | "Something else touched the repo mid-session." |
| Test/build outcomes on the timeline | "Did it verify its own work?" |
| Tokens/cost per module, session duration, tool mix | "Where is the spend going?" |

## 10. v1 scope cut

**In:** npx CLI; Claude Code transcript adapter + optional hooks; FS/git universal layer; SQLite event log; indexer + layout engine; 2.5D map + timeline + replay + live; the four core alerts; session report export; multi-session; macOS + Linux (Windows best-effort).

**Out:** other-agent adapters (M5), OTel, call graphs, any LLM feature, cloud/share service, IDE extensions, historical git archaeology (pre-Codometer history), team features.

## 11. Risks & mitigations

| Risk | Mitigation |
|---|---|
| Transcript/rollout schema drift (all undocumented) | Defensive parsing; unknown-type tolerance; per-version fixture corpus in CI; adapter isolation so one break doesn't kill ingest |
| Hook hot-reload behavior is version-dependent | Hooks are optional; transcripts are primary; `install-hooks` verifies delivery with a ping event |
| 3D demo-ware trap (the category's #1 killer) | Every overlay bound to a §9 decision metric; flat panels for detail; 2D fallback renderer of the same scene graph |
| Renderer perf at 20k files | Instancing, LOD, aggregation; perf budget tested against a large fixture repo |
| Layout instability on renames/refactors | Git rename detection + position inheritance; layout-stability regression tests |
| Native-dep friction in npx cold start (sqlite) | Prefer `node:sqlite` (Node ≥22.5); fall back to JSONL log + in-memory index; prebundle server with esbuild |
| Cost table drift | Prices in a versioned JSON, "estimated" labeling, easy to update |
| Privacy concerns (tool reads agent transcripts) | 100% local, zero egress, documented; prompt text excluded by default (lengths only) |

## 12. Milestones

1. **M1 — Recorder.** CLI skeleton; Claude transcript adapter + FS/git watcher; SQLite event log; plain chronological event feed in the browser. *Proves ingest correctness before any visualization.* — **✅ done 2026-08-20.** Verified end-to-end against real transcripts (backfill + live tail + WS push + git commit/branch events). One deviation from §13: the repo tree is watched with native `fs.watch(root, {recursive: true})` (FSEvents — one handle), not chokidar — chokidar v4 has no fsevents and EMFILE'd on an 8k-directory tree. chokidar remains for the small transcript/git dirs. M1 spikes (hook hot-reload, cross-version fixtures, Codex/opencode samples) still open.
2. **M2 — Index & layout.** tree-sitter outlines, import graph, AST-diff summaries; deterministic circle-pack layout engine with stability tests. — **✅ done 2026-08-20.** web-tree-sitter + bundled wasm grammars (TS/TSX/JS, Python, Go, Rust, Java — devDependencies only; build copies the .wasm files into `dist/grammars/`, so `npx` users get no native builds and no network). `RepoIndexer` builds outlines + import graph at startup (~70ms on this repo), updates incrementally on file events, and annotates `file.edit`/`file.write` events with deterministic AST-diff summaries (verified live: "class `X` added; signature of `y` changed"). Layout via d3-hierarchy circle-pack, siblings name-sorted (never size-sorted, so edits don't reshuffle); tested invariants: determinism, input-order independence, containment/non-overlap, and subtree-internal arrangement preserved under changes elsewhere. New endpoints: `/api/index`, `/api/index/files`, `/api/index/outline?path=`, `/api/index/imports`, `/api/layout`. Import resolution is intentionally shallow (relative/intra-repo only; no tsconfig paths, no node_modules). One deviation: `tree-sitter-wasms` (prebuilt bundle pkg) is ABI-incompatible with web-tree-sitter ≥0.25 — wasm comes from each grammar's own npm package instead.
3. **M3 — Map.** R3F 2.5D renderer; timeline scrub as pure replay; live mode; multi-session coloring. — **✅ done 2026-08-20.** Vite+React+R3F frontend (`ui/`, built into `dist/ui`, served statically by the Hono server) replaces the plain HTML feed. The replay core is `src/replay/scene.ts` — a pure `computeScene(events, t)` fold (exponential heat decay, churn counts, per-session cursor/trail/active state, dominant-session file attribution) shared verbatim between backend tests and the browser; scrub-equals-live is a tested invariant (13 new tests, 53 total). Map: one InstancedMesh for all files (extruded discs; height = radius + churn, color = base tinted toward the owning session's color by heat), all directory outlines in a single LineSegments draw call, session beacons + fading trails, raycast hover tooltip + click → flat side panel (diff hunks, AST summary, tree-sitter outline, per-file history "up to playhead"). Timeline: session/commit markers, per-session-colored activity histogram, drag scrub, wheel zoom, LIVE pin. Verified in a real browser against this repo's own transcripts (429 events, 4 sessions, 17.5k-file layout — including watching its own build session live). Deviations: drei not used (hand-rolled OrbitControls + THREE.Line — fewer deps, nothing else was needed); a small event ticker overlay was kept alongside the map since the audit feed panel proper is M4 territory.
4. **M4 — Decisions.** Analytics, the four alerts, session report export. — **✅ done 2026-08-20.** Pure analytics fold `src/analytics/analytics.ts` — `computeAnalytics(events, t, opts)`, same replay contract as the scene: scrubbing shows exactly the alerts that existed at `t` (tested invariant). The four alerts: **thrash** (≥4 edits of one file within 10min, critical), **edited-but-never-read** (`file.edit` with no prior `file.read` or create in the session), **unattributed** (non-agent FS change while a session is live; bursts within 60s merge into one alert), **blast radius** (import-weighted share of the repo changed — ≥10% warn, ≥20% critical; centrality = normalized 1+in-degree over the import graph, one shared helper used by server and UI). Cost from bundled price table (`src/analytics/prices.ts`, versioned, labeled estimated; unknown models are counted as unpriced, never guessed). Test/build outcomes: deterministic command classification by pattern; pass/fail from the transcript `tool_result.is_error` (the parser now extracts `toolUseId` + `ok` — `toolUseResult` carries no exit code). New endpoints: `/api/analytics`, `/api/report?session=` (self-contained markdown download: summary, cost, alerts, outcomes, files table, diff appendix). UI: alerts HUD (click → file panel), timeline alert triangles + ✓/✗ command pips, per-session est. cost / blast % / report download in the legend. 71 tests pass. Verified live against real sessions — including catching a genuine unattributed change (the nx daemon writing to the repo mid-session).
5. **M5 — Reach.** Codex + opencode adapters; hooks installer polish; docs; npm publish. — **✅ done 2026-08-21** (publish itself pending sign-off). **Codex adapter** (`src/adapters/codex/`): tails `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` with the same offset-tail mechanics as the Claude adapter; supports the enveloped `RolloutLine` format (Codex ≥ Sept 2025 — the older bare format records no cwd and can't be repo-attributed, so it's rejected per-file); repo filtering via `session_meta.cwd`; file events from the authoritative `patch_apply_end` changes map (+ paginated-mode `item_completed` best-effort), never from the tool call; commands from `function_call` (`shell`/`exec_command`/`unified_exec`) and `local_shell_call`, exit codes parsed from both output eras (old JSON `metadata.exit_code`, new `Process exited with code N` header); usage from `token_count.last_token_usage` with cached tokens subtracted from input (OpenAI reports them inclusively), model attributed from the latest `turn_context` and never guessed; uniq keys = file + line number (stable because rollouts are append-only). zstd-compressed (>7d) rollouts skipped. **opencode adapter** (`src/adapters/opencode/`): opencode ≥ v1.2 stores everything in SQLite (`~/.local/share/opencode/opencode.db`, WAL) — the adapter opens it read-only and sweeps session/message/part tables by `time_updated` cursor (chokidar on the `-wal` + 5s interval); rows mutate in place, so the pure mapping layer emits only at terminal states (tool completed/error, assistant message completed) with uniq-key idempotence; costs come from opencode's own `cost` fields (`payload.costUsd`, preferred by analytics over the price table); pre-v1.2 JSON storage unsupported. **Hooks** (`src/hooks/`, built new): `codometer install-hooks`/`uninstall-hooks` write/remove `SessionStart`+`SessionEnd` entries in `<repo>/.claude/settings.local.json`; `POST /api/hook` ingests through the reconciler; hook `session.start` shares the transcript adapter's uniq key so neither source duplicates; the hook command is non-blocking (`curl -m 2 … \|\| true`) and the installer verifies with a server ping. **Publish prep**: name `codometer` free on npm (verified), MIT LICENSE, v0.1.0, `files: [dist]`, all runtime deps moved to devDependencies (the esbuild bundle is self-contained → zero install-time deps; 1.1 MB tarball, 15 files), `prepublishOnly` runs test+typecheck+build. Price table extended with OpenAI models (per-model cached rates; gpt-5.6 family cache-write pricing). 100 tests. Verified live end-to-end with fixture Codex rollouts + a seeded opencode SQLite db: backfill, live tail, and per-agent costs all correct.

**Spikes to run during M1** (flagged unverified by research): hook hot-reload across CC versions; transcript fixtures across CC versions; Codex rollout format sample; opencode SSE stability; web-tree-sitter WASM cold-start cost under npx.

## 13. Tech stack

TypeScript, Node ≥20 (≥22.5 preferred for `node:sqlite`). Ingest: chokidar v4, git plumbing via child_process (no heavy git lib). Parsing: web-tree-sitter + bundled WASM grammars. Server: Hono + `ws`, serves prebuilt static UI. Frontend: Vite, React, react-three-fiber + drei, zustand. Packaging: esbuild-bundled single entry for fast `npx` cold start.

**Research references:** prior-art and data-source reports from 2026-08-20 session — key sources: Claude Code hooks & monitoring docs (code.claude.com/docs), ccusage, CodeScene, CodeCharta, codemap (github.com/JamsusMaximus/codemap), Mindwalk (HN), CodeSee post-mortem coverage, CodeCity effectiveness study.

## 14. Open items

- ~~Confirm the name (**codometer**?) and check npm availability.~~ npm name is free (verified 2026-08-21); package prepped as `codometer@0.1.0`. Final `npm publish` awaits owner sign-off.
- ~~License (MIT?).~~ MIT LICENSE added 2026-08-21.
- Whether prompt text capture is ever offered as an opt-in (privacy default: lengths only).
- Codex: zstd-compressed rollouts (>7 days) and pre-Sept-2025 bare-format sessions are skipped; revisit if history coverage matters.
- opencode: only the ≥v1.2 SQLite storage generation is read; the SSE server (`opencode serve`, :4096) is an alternative ingest path if DB polling ever proves insufficient.
