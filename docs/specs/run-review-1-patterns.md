---
size: medium
difficulty: hard
type: feature
by: to-spec
---
# Name the wasted moves in an agent's run and compare them across agents and models

## Problem

codometer shows what an agent did to a repo, but not how well it worked. When a run fails, I can't tell whether it went in circles, and I can't compare how Claude Code, Codex and opencode, or two models, behave on the same kind of work. Today the only signal is the thrash alert, which counts edits to one file and nothing else.

## Solution

Every session gets an outcome and a list of named patterns found in its event log. `codometer patterns [dir]` prints how often each pattern shows up in sessions that ended passing against sessions that ended failing, split by agent and by model. The session report and the map's alerts name the same patterns.

## Acceptance criteria

1. A session whose last test command failed and whose agent re-applied an edit it had already made before that failure is tagged `repeat-failed-edit`, and one whose last test command passed is not.
   $ node --test --import tsx --test-name-pattern "repeat-failed-edit" test/patterns.test.ts
2. A session that edits a hunk and later puts the hunk's earlier text back is tagged `flip-flop`; a session that reads the same file 5 or more times with no edit to it in between is tagged `reread`; a session that ends with its last command failing and no edit after it is tagged `abandoned`.
   $ node --test --import tsx --test-name-pattern "flip-flop|reread|abandoned" test/patterns.test.ts
3. `codometer patterns [dir]` prints one table row per pattern with its rate in passing and failing sessions, and `--by agent` or `--by model` splits the rows. `--json` prints the same numbers as JSON. Sessions with no test command count as "no outcome" and are shown apart.
   $ node --test --import tsx --test-name-pattern "patterns command" test/patterns.test.ts
4. The markdown session report (`/api/report?session=`) has a Patterns section listing each pattern found with the events that caused it, and the map's alert list shows the new patterns beside thrash.
   $ node --test --import tsx test/analytics.test.ts

## Decisions

- Patterns are computed from the event log alone, as a pure function of the session's events, beside `computeAnalytics`. No LLM calls (CLAUDE.md's rule stands).
- A session's outcome is the result of its last command that `classifyCommand` calls a test: passing, failing or none. Agent and model come from the session's events (`api.usage` carries the model; a session with several models counts under the one with the most output tokens).
- Thresholds (reread count, window sizes) are options with defaults, like `thrashCount`.
- Tests use small hand-built event lists per agent, in the style of the existing analytics tests, not real transcripts.
- The thrash alert stays as it is and is counted in the table as one more pattern.

## Out of scope

- Detecting test gaming (the next spec).
- Running agents (the spec after that).
- Any statistics past rates and counts; small samples are shown with their counts so a reader can judge.
