# codometer

Flight recorder and live map for coding agents. Local-first, deterministic, zero egress — no LLM calls, no cloud, no auth.

```
npx codometer [dir]
```

Starts a local server, ingests what agents are doing to the repo — **Claude Code**, **Codex CLI**, and **opencode**, plus a universal FS/git layer for everything else — and serves a live 2.5D map of the codebase at `http://localhost:4666`: files as extruded discs on a stable circle-pack layout, heat that accumulates and decays as agents touch files, a beacon + trail per session, and a scrubbable timeline where scrubbing is pure replay of the event log.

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

## Claude Code hooks (optional)

Transcripts are the primary source and near-real-time. Hooks add what transcripts can't: an authoritative session end, and instant session start.

```
npx codometer install-hooks [dir]     # writes .claude/settings.local.json
npx codometer uninstall-hooks [dir]
```

The hook command is non-blocking by construction (2s timeout, failures swallowed) and only fires `SessionStart`/`SessionEnd` pings at `localhost:4666/api/hook`. Hooks load when a Claude session starts; already-open sessions won't pick them up.

## Flags

- `--port <n>` (default 4666)
- `--no-open` don't open the browser
- `--db <path>` event log location (default `~/.codometer/data/<repoId>.db`)

## Privacy

100% local. The tool reads agent transcripts/session stores on your machine and writes only to `~/.codometer`. Nothing leaves the machine — no telemetry, no network calls at runtime. Prompt *text* is never recorded, only lengths. Costs are estimates.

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
