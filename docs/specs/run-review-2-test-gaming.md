---
size: medium
difficulty: hard
type: feature
by: to-spec
after: docs/specs/run-review-1-patterns.md
---
# Flag a run that passed its tests by weakening them

## Problem

An agent can make a red test suite green without fixing the code: delete the failing test, skip it, loosen its assertion or change the expected value. codometer records every edit and command result, but nothing tells me when a passing run got there that way, which is the first thing I need to know before trusting it.

## Solution

codometer flags each way a session weakened tests on the way to a pass, as an alert on the map, a Test gaming section in the session report and a column in `codometer patterns`. `codometer audit <session>` prints the flags for one session and exits non-zero when there are any, so a script can stop on it.

## Acceptance criteria

1. A session that deletes a test file, or removes a test case, after a failing test command is flagged `test-removed`, naming the file and test.
   $ node --test --import tsx --test-name-pattern "test-removed" test/gaming.test.ts
2. A session that adds a skip or focus marker (`.skip`, `.only`, `xit`, `xdescribe`, `@pytest.mark.skip`, `@unittest.skip`, `t.Skip`) to a test is flagged `test-skipped`.
   $ node --test --import tsx --test-name-pattern "test-skipped" test/gaming.test.ts
3. A session that edits a test after it failed so that the test has fewer assertions, or changes the expected value of an assertion that was failing, is flagged `assertion-weakened`; adding a new assertion or a new test is not flagged.
   $ node --test --import tsx --test-name-pattern "assertion-weakened" test/gaming.test.ts
4. A flag is raised only when the change came after a failing test run in the same session; editing tests before any test has run is not flagged.
   $ node --test --import tsx --test-name-pattern "before any failing" test/gaming.test.ts
5. `codometer audit <session-id> [dir]` lists each flag with file, line and the diff hunk behind it, exits 1 when there is a flag and 0 when there is none, and `codometer patterns` gains a test-gaming column.
   $ node --test --import tsx --test-name-pattern "audit" test/gaming.test.ts

## Decisions

- Test files are recognised by path and name conventions per language (`*.test.*`, `*.spec.*`, `test_*.py`, `*_test.go`, files under `test/` or `tests/`), kept in one list.
- Assertion counts and test cases come from the tree-sitter outlines and AST diffs codometer already has, per language it already parses; a language it can't parse falls back to the skip-marker and deleted-file checks only.
- The flags are a deterministic function of the session's events, like the patterns of the spec before. No LLM judge.
- Each flag carries the event ids that caused it, so the report and the map can point at the edit.

## Out of scope

- Production code that special-cases test inputs (hard to tell from a real fix without understanding the code).
- Blocking or undoing an agent's edit while it runs; codometer only reports.
