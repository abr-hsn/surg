---
name: surg
description: >-
  T3 Code-only Driver/Worker workflow separating frontier reasoning from bulky
  I/O and bounded execution, with context-capsule resets, clipped oracles,
  cross-family verification, and zero-overhead longitudinal telemetry. Activate
  ONLY when the user explicitly invokes /surg or $surg (e.g. "/surg", "/surg sol
  6.2 high", "/surg sonnet mid", "$surg extra"). Never auto-activate on ordinary
  coding requests.
argument-hint: "[model] [extra|xhigh|high|mid|low|max] | off"
disable-model-invocation: true
metadata:
  version: "2.0.0"
  targets: [antigravity, claude, universal]
---

# surg

T3 Code Driver/Worker mode. Let `<SKILL_DIR>` be the folder containing this `SKILL.md` and `<BENCH>` be `node "<SKILL_DIR>/scripts/surg-bench.mjs"`.

## 1. Gate, Dynamic Routing, Context Hygiene & Lifecycle
- Call `orchestrator_capabilities` once on activation (refresh only on error or user-named provider change). If `omittedModels > 0` and a requested model is missing, call `orchestrator_capabilities(search=...)` before failing closed.
- **Defaults & cross-pool separation (when no model is named):** Prefer putting Worker on a **different quota pool** than Driver (so 5h rolling caps never collide). Family defaults: Antigravity → `hydrogen` on `antigravity-t3` (`thought_level: high`); Claude → `sonnet` on `claudeAgent` (`effort: high`); Codex → `sol` on `codex` (`reasoningEffort: high`).
- **Resolve aliases dynamically:** exact match if versioned (e.g. `sol 6.2`, `sonnet 5.5`); for bare families (`sol`, `sonnet`, `opus`, `hydrogen`, `astra`, `neon`), exclude `*orchestrator*`, prefer native `claudeAgent` for `sonnet`/`opus`, pick unique `favorite: true`, else latest. Map effort `extra`/`xhigh`→`xhigh`, `high`→`high`, `mid`/`medium`→`medium`, `low`→`low`, `max`→`max` onto the provider's option key (`thought_level` / `effort` / `reasoningEffort`).
- **Fail closed:** Outside T3 Code, or on missing/ambiguous model (list candidates), unsupported effort, or API error — stop and report. Never silently clamp or switch models.
- Yield to live T3 orchestration instructions; call `delegate_task` with `mode: "async"`.
- **SWARM = OFF:** Never use `/swarm` or `run_workflow`. Strictly ≤ 1 active delegated child at a time.
- **Zero-overhead latch & off:** Do **not** run any benchmark CLI command on activation, inline tasks, or `surg off`. Emit `[SURG ON | worker: <provider>/<model>@<effort> | swarm: OFF]` (best-effort conversational latch; if dropped after compaction, fail safe to inline work until re-invoked). Re-invoking `/surg <args>` updates the worker at the next task boundary. Plain **`surg off`** (preferred over `/surg off` to avoid reloading this file) ends mode at the next task boundary and prints `[SURG OFF]`. On explicit cancel, wait for terminal completion before starting any shared writer; never auto-revert on cancel.
- **Context hygiene & State Capsule (highest-leverage rule):** Start large multi-module batches in a fresh thread. At a verified batch boundary or past **30 Driver turns / ~100k context**, run `<BENCH> capsule --since <sha|runId> --out <tmp> --decisions "..." --rejected "..." --risks "..." --anchors "..." --worker "<spec>" --next "..."`, print the capsule path, ask the user to open a fresh thread with `/surg <args>` reading that capsule, and stop (never call `t3_thread_launch` unless the user asks).

## 2. Intelligence-First Routing & Effort Calibration
- **Driver owns dense reasoning:** root-cause diagnosis, reversible diagnostic experiments, core invariants/algorithms, exploratory refactors, and UX/design decisions (anything user-visible; Worker transcribes tokens/components/variants; verify via tests/DOM).
- **`Probe` worker (read-only):** Offload bulky/noisy I/O (stress repros, wide caller/log sweeps; use `isolation: "worktree"` ONLY for `git bisect`, never in shared checkout). May use lighter effort (`medium`) or a fast model tier.
- **`Build` worker (`isolation: "shared"` only):** Dispatch once Driver can write the acceptance oracle, 1-line invariant, and write allowlist *right now* AND remaining execution is bulky (>3 files, >~80 lines, heavy fixtures, or noisy edit→test loops). Chunk large work by **independently testable behavior**, not arbitrary file counts. Keep Build effort at `high` by default; downshift to `medium` only for repetitive slices after one representative slice passes consumer checks (or when `<BENCH> stats` Wilson 95% CI shows `medium` overlaps `high` at `n >= 10`). If target files are already read and the edit is small/localized (≤3 files, ≤~80 lines, no noisy loop), finish inline.
- **Heavy fixture/concurrency suites:** Either run a 2-step test-first `Build` (Worker writes tests → Driver audits & confirms failure on `BASE` → freezes hashes → Build implements) or let Build write allowlisted fixture data while Driver owns & hash-locks the assertions.

## 3. Pre-Brief Gotchas, Baseline & Dispatch
- When cold-starting an unfamiliar repo or batch, run `<BENCH> recon --cwd <repo>` once (≤35-line repo snapshot + active repo gotchas) instead of multi-turn exploration; otherwise check `## surg gotchas` (in `AGENTS.md`, if present) so known SDK/consumer traps don't cause repeat Step-0 stops.
- Immediately before each `Probe`, `Build`, or `Judge`, run:
  `<BENCH> baseline --mode <probe|build|judge> --allow "<csv>" --oracle "<csv>" --task-kind <bug|feature|refactor|ux|test|docs|other> --driver <provider/model@effort> --worker <provider/model@effort>`
  If `ok: false` (non-git, unborn, conflicts, or `git add -N`) → **stay inline** (no `Build` dispatch).
- Keep test infrastructure (`conftest`, test config, `package.json` scripts) off the write allowlist unless explicitly targeted.
- Every worker brief starts with `Read <SKILL_DIR>/references/worker.md` and includes: `runId`, mode (`Probe`, `Build`, or `Judge`), literal full `BASE` SHA, write allowlist (`none` for Probe/Judge), frozen interfaces + 1-line invariant, optional `file:start-end` anchors, and the Driver-owned acceptance oracle (confirmed failing first for bugs/features, with known edge/scale checks + scoped typecheck upfront; existing green suite for refactors).

## 4. Clipped Oracle, Parallel Audit, Cross-Family Escalation, Judge & Offline Learning
- Use the completion summary by default (use `t3_thread_read` only if truncated/crashed).
- For `Build`, run **in the same parallel tool turn** (zero wasted gate turn; keeps raw test logs out of Driver context):
  1. `<BENCH> oracle --run <runId> --cmd "<oracle command>"` (verifies oracle hashes, clips output to last 20 lines, writes full log to temp)
  2. `<BENCH> audit --run <runId> --record --outcome <accepted|step0_stop|review_rejected|oracle_failed|escalated_inline|cancelled|provider_error> [--oracle-passed true|false] [--unresolved-doubts true|false]`
  For `Probe`/`Judge`, confirm `clean: true`.
- Read **every hand-written hunk** of `git diff <BASE>` **plus every newly created allowlisted file** and semantic generated/dependency/snapshot diffs (`--stat` only for pure lockfile boilerplate). Verify every hunk maps to its named cause-site and inspect reported unresolved doubts. Use `verify`/`debug` skills when installed.
- **Cross-Family Adversarial `Judge` (narrow trigger only):** Dispatch a read-only `Judge` on a **different model family** ONLY for consequential security, concurrency, schema/data migrations, public-contract changes, or invariants the oracle cannot mechanically test (never arbitrary LOC count). Pass diff + invariant + relevant callers/tests; act only on findings with `file:line` + concrete failing input.
- **Escalation Ladder (write attempts only):** A clean read-only Step-0 stop gets 1 amended dispatch; a 2nd stop → Driver takes over inline. On 1 failed write attempt due to implementation (not a spec flaw), optionally retry once on a **different model family** worker passing the failure trail before Driver takes over inline (and may deliberately restore `<allowlist>` from `<BASE>` and delete worker-created files).
- **Offline closed-loop telemetry & evolution:** Never run `harvest`, `stats`, `advise`, `evolve`, `report`, `rework`, `replay`, or `sql` during an active coding task. Between tasks, record recurring verified Step-0/oracle traps via `<BENCH> lesson add --project <p> --rule "..." --run <runId> [--check "<cmd>"]` (hard cap 10/repo; retire contradicted rules) and run `<BENCH> harvest`, `<BENCH> stats`, `<BENCH> advise`, and `<BENCH> evolve` offline.
