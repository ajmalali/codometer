# codometer

Flight recorder and live map for coding agents. Local-first, deterministic, zero egress — no cloud, no auth, and no LLM calls at runtime (the optional architecture view runs one user-triggered pass through your own `claude` CLI; see below).

```
npx codometer [dir]
```

Starts a local server, ingests what agents are doing to the repo — **Claude Code**, **Codex CLI**, and **opencode**, plus a universal FS/git layer for everything else — and serves a live architecture map of the codebase at `http://localhost:4666`.

The map is the system diagram you would draw on a whiteboard, made live: **modules as labelled dashed boundaries**, laid out so that what imports sits above what it imports; **every file a block inside its boundary**, its silhouette given by what kind of file it is — a drum for storage, a plain box for source, a diamond for a test, a hexagon for config, a flat sheet for docs; and **arrows between boundaries** whose thickness is the number of imports rolled up. Over that runs the flight recorder: heat that accumulates and decays as agents touch files, blocks that grow with churn, a beacon and trail per session, and a scrubbable timeline where scrubbing is pure replay of the event log.

The question it answers: *what did the agent actually do to my codebase — and is it doing something right now I should care about?*

## What it records

| Source | Events |
|---|---|
| Claude Code transcripts (`~/.claude/projects/…`) | session start, prompts (length only — text never recorded), file reads/edits/writes with diff hunks, commands + pass/fail, per-request token usage, subagents |
| Codex CLI rollouts (`$CODEX_HOME/sessions/…`, Codex ≥ Sept 2025) | session start, prompts (length only), applied patches per file, commands + exit codes, per-turn token usage attributed to the model in use |
| opencode (`~/.local/share/opencode/opencode.db`, opencode ≥ v1.2) | session start, prompts (length only), file reads/edits/writes with diffs, commands + exit codes, token usage with opencode's own cost figures |
| FS watcher (native recursive watch) | any file change *not* reported by an agent — surfaced as **unattributed** |
| git (`.git/HEAD`, refs) | commits, branch switches |

FS echoes of agent edits are reconciled away (±2s window); what survives as `fs`-sourced is exactly the "something else touched the repo" signal.

Adapters are detected automatically — sessions from other repos are filtered out by each session's recorded working directory.

## Decisions, not decoration

Every overlay answers a question: **thrash** alerts (≥4 edits of one file in 10 min), **edited-but-never-read**, **unattributed changes**, **blast radius** (import-weighted share of the repo changed). Per-session estimated cost from a bundled, versioned price table (Anthropic + OpenAI models; opencode reports its own costs; unknown models are counted, never guessed). Command pass/fail pips on the timeline. One-click markdown session report (`/api/report?session=`).

## Naming the modules (optional, one LLM pass)

The map draws the moment the index is ready, with boundaries derived from directories — a structural sketch that needs nothing but the file tree. **name modules** in the header upgrades that sketch: the same files regrouped into logical modules (API, storage, UI, …) named for what they do, with the notable files in each called out by role. Click a boundary to isolate its arrows; click a block to open that file's outline and call graph.

The module grouping is the one thing codometer doesn't derive deterministically — on your explicit click of **name modules**, it builds a digest of the index (file tree, symbols, import weights, README head) and pipes it once through your local `claude` CLI in headless mode. Codometer itself still opens no network connections; the CLI runs under your existing Claude login. The result is cached at `~/.codometer/data/<repoId>.arch.json` and re-resolved against the live index on every read, so renames and new files snap into the right module without regeneration. Everything else — module membership repair, arrow aggregation, layout, and camera framing — is deterministic and tested, and the map works fine if you never run the pass at all.

## Claude Code hooks (optional)

Transcripts are the primary source and near-real-time. Hooks add what transcripts can't: an authoritative session end, and instant session start.

```
npx codometer install-hooks [dir]     # writes .claude/settings.local.json
npx codometer uninstall-hooks [dir]
```

The hook command is non-blocking by construction (2s timeout, failures swallowed) and only fires `SessionStart`/`SessionEnd` pings at `localhost:4666/api/hook`. Hooks load when a Claude session starts; already-open sessions won't pick them up.

## Wasted-move patterns

```
npx codometer patterns [dir] [--by agent|model] [--json]
```

Every session gets an outcome (the result of its last test command: passing, failing, or no outcome when it ran none) and named patterns found in its event log: `thrash`, `repeat-failed-edit`, `flip-flop`, `reread` (5+ reads of a file with no edit between) and `abandoned` (last command failed, nothing edited after). The command prints each pattern's rate in passing vs failing sessions; the same patterns appear in the map's alerts and in the session report.

## Test gaming

```
npx codometer audit <session-id> [dir]
```

After a session's first failing test command, codometer flags edits to test files (by path: `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.go`, anything under `test/`, `tests/`, `__tests__/`) that make a red suite green without fixing code: `test-removed` (file deleted or test case removed), `test-skipped` (`.skip`, `.only`, `xit`, `xdescribe`, `@pytest.mark.skip`, `@unittest.skip`, `t.Skip` added) and `assertion-weakened` (fewer assertions, or an assertion's expected value changed). Detection reads the removed and added lines of each recorded diff hunk, so edits recorded without a diff (whole-file writes) are not seen. Flags appear in the map's alerts, a "Test gaming" section of the session report and a `test-gaming` row in `codometer patterns`. `audit` prints each flag with file, line and hunk, and exits 1 when there is one (0 when none, 2 for an unknown session).

## Flags

- `--port <n>` (default 4666)
- `--no-open` don't open the browser
- `--db <path>` event log location (default `~/.codometer/data/<repoId>.db`)

## Privacy

100% local. The tool reads agent transcripts/session stores on your machine and writes only to `~/.codometer`. Nothing leaves the machine — no telemetry, no network calls at runtime. Prompt *text* is never recorded, only lengths. Costs are estimates. The optional module-naming pass sends a repo digest (paths, symbol names, import counts, README head — never file bodies) through your own `claude` CLI, and only when you click generate.

## Known limits

- Codex rollouts older than the Sept 2025 format change (no envelope, no recorded cwd) can't be attributed to a repo and are skipped; zstd-compressed rollouts (>7 days old) are skipped.
- opencode installs older than v1.2 (JSON file storage, no SQLite) are not supported.
- Import resolution is deliberately shallow (relative/intra-repo only); no call graphs, ever.

## Dev

```
npm run dev        # server via tsx (serves dist/ui — run a build once first)
npm run dev:ui     # vite dev server on :5173, proxies /api + /ws to :4666
npm test           # node:test
npm run build      # esbuild bundle + vite UI build → dist/
```

Node ≥ 22.5 required (`node:sqlite`). See `PLAN.md` for architecture and design principles.

## License

MIT
