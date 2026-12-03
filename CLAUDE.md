# Codometer

Local-first `npx` flight recorder + live 2.5D map of what coding agents do to a codebase. Deterministic only — no LLM calls at runtime, no cloud, no egress.

The map is the architecture diagram (M7, 2026-08-24): modules as dashed boundaries, files as category-shaped blocks inside them, import arrows between boundaries. Boundaries come from directories until the optional module-naming pass runs. Layout, shapes, and camera framing all live in pure modules under `src/layout/` and are tested without a browser.

**Read `PLAN.md` before doing anything.** It is the finalized v1 plan (2026-08-20): principles, locked decisions, architecture, event schema, adapter contracts, scope cut, risks, and milestones M1–M5. All five milestones are implemented and verified (see the milestone entries for what shipped and the deviations); the only remaining step is `npm publish`, which needs the owner's npm login and sign-off.

Key constraints that override convention:
- No LLM calls at runtime. All "smart" summaries come from tree-sitter AST diffing. *(Revised 2026-08-23, owner request: the architecture view's module map is the one exception — an opt-in, user-triggered one-shot pass that shells out to the user's local `claude` CLI (`src/arch/`), cached as JSON and re-resolved deterministically against the index on every read. Nothing else may call an LLM.)* *(Revised 2026-12-03: the second opt-in exception is `codometer trial` (`src/trial/`), the one command that starts agents — it runs the user's own `claude -p`, `codex exec` and `opencode run` headless under their own logins, each in its own worktree, and grades them with a verify script. Codometer itself still makes no LLM calls of its own.)*
- No network egress from the tool. Everything local. (The arch pass and `trial` delegate to the user's own agent CLIs under their own logins; codometer itself opens no connections.)
- No whole-program semantic analysis. Indexing is: file tree, symbol outlines, import graph, and a heuristic syntactic call graph (tree-sitter call sites + name-based resolution: same-file first, then imported files). No type resolution, no cross-file method dispatch, no cross-language linking. *(Revised 2026-08-21 — was "no call graphs".)*
- Everything derives from the append-only event log; the renderer is a pure function of `(index, events, t)`.
