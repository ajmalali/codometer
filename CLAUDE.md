# Codometer

Local-first `npx` flight recorder + live 2.5D map of what coding agents do to a codebase. Deterministic only — no LLM calls at runtime, no cloud, no egress.

**Read `PLAN.md` before doing anything.** It is the finalized v1 plan (2026-08-20): principles, locked decisions, architecture, event schema, adapter contracts, scope cut, risks, and milestones M1–M5. All five milestones are implemented and verified (see the milestone entries for what shipped and the deviations); the only remaining step is `npm publish`, which needs the owner's npm login and sign-off.

Key constraints that override convention:
- No LLM calls, ever. All "smart" summaries come from tree-sitter AST diffing.
- No network egress from the tool. Everything local.
- No call graphs / deep semantic indexing — file tree, symbol outlines, import graph only.
- Everything derives from the append-only event log; the renderer is a pure function of `(index, events, t)`.
