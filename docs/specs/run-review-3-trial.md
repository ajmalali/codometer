---
size: large
difficulty: hard
type: feature
by: to-spec
after: docs/specs/run-review-2-test-gaming.md
---
# Run several coding agents on one real issue and grade them with a verify script

## Problem

To compare agents and models on real work I set up a repo by hand, run each agent, check its fix and read its transcript, one at a time. Nothing keeps the setup identical between agents, nothing proves the check I grade with actually tells a fix from no fix, and the results end up in my notes instead of one comparable report.

## Solution

`codometer trial` takes a repository, the commit an issue was filed against, the issue text and a verify script. It checks the script fails on that commit (and passes on a known fix when one is given), runs each chosen agent headless in its own clean worktree with the same prompt, grades each result with the script, and writes one markdown report: per agent and model, whether the fix passed, cost, time, files touched, and the patterns and test-gaming flags codometer found in the run.

## Acceptance criteria

1. `codometer trial --repo <url-or-path> --base <commit> --issue <file> --verify <script> --agents claude-code` runs Claude Code headless in a fresh worktree at the base commit with the issue as its prompt, runs the verify script on the result, and prints passed or failed.
   $ node --test --import tsx --test-name-pattern "runs one agent" test/trial.test.ts
2. Before any agent runs, the trial runs the verify script on the base commit and stops with a clear error if it passes there; with `--reference <commit>` it also stops if the script fails on the reference fix.
   $ node --test --import tsx --test-name-pattern "verify script on the base" test/trial.test.ts
3. `--agents claude-code,codex,opencode` runs each agent in its own worktree with the same prompt, and `--runs <n>` repeats each; `--model <agent>=<model>` sets the model an agent uses.
   $ node --test --import tsx --test-name-pattern "several agents" test/trial.test.ts
4. The trial writes `report.md` and `results.jsonl` in its output folder: one line per run with agent, model, verify result, cost, wall time, files changed, patterns and test-gaming flags, and a table comparing agents. The runs' sessions show in codometer like any other session.
   $ node --test --import tsx --test-name-pattern "report" test/trial.test.ts
5. The README documents `codometer trial`, says it is the one command that starts agents, and gives one worked example.

## Decisions

- This is the second opt-in exception to "no LLM calls at runtime", like the module-naming pass: codometer starts the person's own agent CLIs (`claude -p`, `codex exec`, `opencode run`) under their own logins and opens no network connection itself. CLAUDE.md and PLAN.md are updated to say so.
- Each run gets its own git worktree from a clone at the base commit, so no run sees another's work or anything after the base.
- The verify script is run with the worktree as its working directory; exit code 0 is a pass. Its output is kept beside the run.
- Cost, tokens and model come from the session codometer ingests for that worktree, through the existing adapters and price table, not from the agent CLI's stdout.
- Tests use fake agent executables put first on PATH that make a scripted edit and write a transcript fixture, so no real agent or network is used in the suite.
- One trial runs one run at a time by default; `--jobs <n>` allows parallel runs.

## Out of scope

- Fetching issue text or the base commit from GitHub automatically; the person gives both.
- A UI page for trials; the report is markdown.
- Choosing or curating which issues to run.
