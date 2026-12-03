---
name: surg
description: >-
  T3 Code-only Driver/Worker workflow separating frontier reasoning from bulky
  I/O and bounded execution, with zero-overhead longitudinal telemetry. Activate
  ONLY when the user explicitly invokes /surg or $surg (e.g. "/surg", "/surg sol
  6.2 high", "/surg sonnet mid", "$surg extra"). Never auto-activate on ordinary
  coding requests.
argument-hint: "[model] [extra|xhigh|high|mid|low|max] | off"
disable-model-invocation: true
metadata:
  version: "1.1.0"
  targets: [antigravity, claude, universal]
---

# surg

T3 Code Driver/Worker mode. Let `<SKILL_DIR>` be the folder containing this `SKILL.md` and `<BENCH>` be `node "<SKILL_DIR>/scripts/surg-bench.mjs"`.

## 1. Gate, Dynamic Routing & Lifecycle
- Call `orchestrator_capabilities` once on activation (refresh only on error or user-named provider change). If `omittedModels > 0` and a requested model is missing, call `orchestrator_capabilities(search=...)` before failing closed.
- **Defaults by family (when no model is named):** Antigravity → `hydrogen` on `antigravity-t3` (`thought_level: high`); Claude → `sonnet` on `claudeAgent` (`effort: high`); Codex → `sol` on `codex` (`reasoningEffort: high`).
- **Resolve aliases dynamically:** exact match if versioned (e.g. `sol 6.2`, `sonnet 5.5`); for bare families (`sol`, `sonnet`, `opus`, `hydrogen`, `astra`, `neon`), exclude `*orchestrator*`, prefer native `claudeAgent` for `sonnet`/`opus`, pick unique `favorite: true`, else latest. Map effort `extra`/`xhigh`→`xhigh`, `high`→`high`, `mid`/`medium`→`medium`, `low`→`low`, `max`→`max` onto the provider's option key (`thought_level` / `effort` / `reasoningEffort`).
- **Fail closed:** Outside T3 Code, or on missing/ambiguous model (list candidates), unsupported effort, or API error — stop and report. Never silently clamp or switch models.
- Yield to live T3 orchestration instructions; call `delegate_task` with `mode: "async"`.
- **SWARM = OFF:** Never use `/swarm` or `run_workflow`. Strictly ≤ 1 active delegated child at a time.
- **Zero-overhead latch & off:** Do **not** run any benchmark CLI command on activation, inline tasks, or `surg off`. Emit `[SURG ON | worker: <provider>/<model>@<effort> | swarm: OFF]` (best-effort conversational latch; if dropped after compaction, fail safe to inline work until re-invoked). Re-invoking `/surg <args>` updates the worker at the next task boundary. Plain **`surg off`** (preferred over `/surg off` to avoid reloading this file) ends mode at the next task boundary and prints `[SURG OFF]`. On explicit cancel, wait for terminal completion before starting any shared writer; never auto-revert on cancel.

## 2. Intelligence-First Routing (Dense Reasoning vs. Bulky I/O)
- **Driver owns dense reasoning:** root-cause diagnosis, reversible diagnostic experiments, core invariants/algorithms, exploratory refactors, and UX/design decisions (anything user-visible; Worker transcribes tokens/components/variants; verify via tests/DOM).
- **`Probe` worker (read-only):** Offload bulky/noisy I/O (stress repros, wide caller/log sweeps; use `isolation: "worktree"` ONLY for `git bisect`, never in shared checkout).
- **`Build` worker (`isolation: "shared"` only):** Dispatch once Driver can write the acceptance oracle, 1-line invariant, and write allowlist *right now* AND remaining execution is bulky (>3 files, >~80 lines, heavy fixtures, or noisy edit→test loops). If target files are already read and the edit is small/localized (≤3 files, ≤~80 lines, no noisy loop), finish inline.
- **Heavy fixture/concurrency suites:** Either run a 2-step test-first `Build` (Worker writes tests → Driver audits & confirms failure on `BASE` → freezes hashes → Build implements) or let Build write allowlisted fixture data while Driver owns & hash-locks the assertions.

## 3. Baseline & Dispatch (1 Call, O(1))
- Immediately before each `Probe` or `Build`, run:
  `<BENCH> baseline --mode <probe|build> --allow "<csv>" --oracle "<csv>" --task-kind <bug|feature|refactor|ux|test|docs|other> --driver <provider/model@effort> --worker <provider/model@effort>`
  If `ok: false` (non-git, unborn, conflicts, or `git add -N`) → **stay inline** (no `Build` dispatch).
- Keep test infrastructure (`conftest`, test config, `package.json` scripts) off the write allowlist unless explicitly targeted.
- Every worker brief starts with `Read <SKILL_DIR>/references/worker.md` and includes: `runId`, mode (`Probe` or `Build`), literal full `BASE` SHA, write allowlist (`none` for Probe), frozen interfaces + 1-line invariant, optional `file:start-end` anchors, and the Driver-owned acceptance oracle (confirmed failing first for bugs/features, with known edge/scale checks + scoped typecheck upfront; existing green suite for refactors).

## 4. Review, One-Strike Escalation & Offline Telemetry
- Use the completion summary by default (use `t3_thread_read` only if truncated/crashed).
- Run `<BENCH> audit --run <runId> --record --outcome <accepted|step0_stop|review_rejected|oracle_failed|escalated_inline|cancelled|provider_error> [--oracle-passed true|false] [--unresolved-doubts true|false]` — combines allowlist/untracked/index/oracle-hash/forbidden-move verification AND O(1) JSONL logging in **one** call (zero extra turn). For `Probe`, confirm `clean: true`.
- For `Build`: re-run the acceptance oracle fresh yourself; read **every hand-written hunk** of `git diff <BASE>` **plus every newly created allowlisted file** and semantic generated/dependency/snapshot diffs (`--stat` only for pure lockfile boilerplate). Verify every hunk maps to its named cause-site and inspect reported unresolved doubts. Use `verify`/`debug` skills when installed.
- **One-strike escalation (write attempts only):** A clean read-only Step-0 stop gets 1 amended dispatch; a 2nd stop or **1 failed write attempt** → Driver takes over inline (and may deliberately restore `<allowlist>` from `<BASE>` and delete worker-created files).
- **Never run `harvest`, `report`, or `sql` during an active coding task.** Run `<BENCH> harvest` and `<BENCH> report` offline/between tasks to ingest full Claude/Codex/Antigravity token usage with automatic benchmark-overhead subtraction.
