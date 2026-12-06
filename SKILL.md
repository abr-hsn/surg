---
name: surg
description: >-
  T3 Code-only Driver/Worker orchestration + acceleration system combining
  frontier reasoning, always-on surg-mcp token compression, State Capsule
  context resets, safe parallel Probe/worktree Build acceleration, clipped
  hash-locked oracles, cross-family Judge verification, and zero-overhead
  longitudinal telemetry. Activate ONLY when the user explicitly invokes /surg
  or $surg (e.g. "/surg", "/surg sol 6.2 high", "/surg sonnet mid", "$surg
  extra"). Never auto-activate on ordinary coding requests.
argument-hint: "[model] [extra|xhigh|high|mid|low|max] | off"
disable-model-invocation: true
metadata:
  version: "3.1.0"
  targets: [antigravity, claude, universal]
---

# surg

T3 Code Frontier Driver / Multi-Pool Worker mode. Let `<SKILL_DIR>` be the folder containing this `SKILL.md` and `<BENCH>` be `node "<SKILL_DIR>/scripts/surg-bench.mjs"` (or call the `surg` MCP tool `surg_gate`).

## 1. Gate, Dynamic Routing, Context Hygiene & Parallel Acceleration
- Call `orchestrator_capabilities` once on activation (refresh only on error or user-named provider change). If `omittedModels > 0` and a requested model is missing, call `orchestrator_capabilities(search=...)` before failing closed.
- **Cross-pool defaults (when no model is named):** Put Workers on a **different quota pool** than Driver so 5h rolling caps never collide. Family defaults: Antigravity → `hydrogen` on `antigravity-t3` (`thought_level: high`; avoid `carbon` as a routine workhorse — ~3× Antigravity quota weight); Claude → `sonnet` on `claudeAgent` (`effort: high`); Codex → `sol` on `codex` (`reasoningEffort: high`; never use Codex `Fast`/`Ultrafast` 2×/6× speed modes on background workers). Note: budget Codex tier is `gpt-6-luna` (no `gpt-6.2-luna`).
- **Resolve aliases dynamically:** exact match if versioned (e.g. `sol 6.2`, `sonnet 5.5`); for bare families (`sol`, `sonnet`, `opus`, `hydrogen`, `astra`, `neon`), exclude `*orchestrator*`, prefer native `claudeAgent` for `sonnet`/`opus`, pick unique `favorite: true`, else latest. Map effort `extra`/`xhigh`→`xhigh`, `high`→`high`, `mid`/`medium`→`medium`, `low`→`low`, `max`→`max` onto the provider's option key (`thought_level` / `effort` / `reasoningEffort`).
- **Fail closed:** Outside T3 Code, or on missing/ambiguous model (list candidates), unsupported effort, or API error — stop and report. Never silently clamp or switch models.
- Yield to live T3 orchestration instructions; call `delegate_task` with `mode: "async"`. Never use `/swarm` or `run_workflow`.
- **Safe Concurrency Policy:**
  - `isolation: "shared"` write `Build`: strictly **≤ 1 active writer** (zero checkout collisions).
  - Read-only `Probe` / `Judge`: up to **3 concurrent** delegates across pools.
  - Parallel `isolation: "worktree"` `Build`: up to **3 concurrent** builds ONLY from clean committed `HEAD` when tasks are independently testable with disjoint interfaces/files; Driver merges sequentially and re-runs the full unified oracle after each merge.
- **Zero-overhead latch & off:** Do **not** run any benchmark CLI on activation, inline tasks, or `surg off`. Emit `[SURG ON | worker: <provider>/<model>@<effort> | mode: v3]`. Re-invoking `/surg <args>` updates the worker at the next task boundary. Plain **`surg off`** ends mode at the next boundary and prints `[SURG OFF]`. On cancel, wait for terminal completion before starting any shared writer; never auto-revert on cancel.
- **Context Hygiene, Cache Stability & State Capsule (Highest-Leverage Rule):** Prefer `surg` MCP (`code_outline`, `read_slice`, `search_compact`, `run_compact`) over raw whole-file reads and unclipped logs in EVERY turn. Never flip model/effort mid-thread (wipes 100% of Anthropic/Gemini KV cache — escalate only via a fresh capsule thread). Check `session_pulse` at batch boundaries; when `status = red` (≥85k ctx or ≥25 Driver turns), a cliff/cache alarm fires, or at any major verified boundary, run `<BENCH> capsule --since <sha|runId> --out <tmp> --decisions "..." --rejected "..." --risks "..." --anchors "..." --worker "<spec>" --next "..."`, print the path, ask the user to open a fresh T3 thread with `/surg <args>` reading that capsule, and stop (never call `t3_thread_launch` unless the user asks).

## 2. Intelligence-First Routing & Effort Calibration
- **Driver owns dense reasoning:** root-cause diagnosis, reversible diagnostic experiments, core invariants/algorithms, exploratory refactors, UX/design decisions, and acceptance-oracle authorship.
- **`Probe` worker (read-only):** Offload bulky/noisy I/O (stress repros, wide caller/log sweeps; `isolation: "worktree"` ONLY for `git bisect`). May use lighter effort (`medium`) or a fast tier (`hydrogen`, `luna`, `sol@low`).
- **`Build` worker & Effort Calibration:** Dispatch once Driver can write the acceptance oracle, 1-line invariant, and write allowlist *now* AND remaining execution is bulky (>3 files, >~80 lines, heavy fixtures, or noisy edit→test loops). Chunk large features by **independently testable behavior**, not arbitrary file counts. **Effort curves:** default flat-curve slices (boilerplate, CRUD, UI wiring, test scaffolding, mechanical refactors) to `medium` (or `low → high` cascade on deterministic build/test failure); keep unfamiliar root-cause, ABI/header, or multi-file invariant work at `high`/`xhigh`. Never push a mid-tier model to `xhigh`/`max` (escalate the *model* instead) and ban `max` on routine builds (overthinking degrades pass rate). Never send >100k prompts to Haiku (5× cliff) or >272k to GPT-6.2 (2×/1.5× cliff). Small localized edits (≤3 files, ≤~80 lines, no noisy loop) finish inline.
- **Heavy fixture/concurrency suites:** 2-step test-first `Build` (Worker writes tests → Driver audits & confirms failure on `BASE` → freezes hashes → Build implements) or Build writes allowlisted fixture data while Driver owns & hash-locks assertions.

## 3. Pre-Brief Recon, Baseline & Dispatch
- Cold-starting a repo or batch: run `<BENCH> recon --cwd <repo>` once (≤35-line snapshot + active repo gotchas) instead of multi-turn exploration; otherwise check `## surg gotchas` (in `AGENTS.md`).
- Immediately before each `Probe`, `Build`, or `Judge`, run:
  `<BENCH> baseline --mode <probe|build|judge> --allow "<csv>" --oracle "<csv>" [--require "<sdk/header paths>"] --task-kind <bug|feature|refactor|ux|test|docs|other> --driver <provider/model@effort> --worker <provider/model@effort>`
  If `ok: false` (non-git, unborn, conflicts, `git add -N`, or `preflight_missing_paths`) → fix paths or **stay inline** (no shared `Build`).
- Keep test infrastructure (`conftest`, test config, `package.json` scripts) off the write allowlist unless explicitly targeted.
- Brief starts with `Read <SKILL_DIR>/references/worker.md` and includes: `runId`, mode (`Probe` | `Build` | `Judge`), isolation (`shared` | `worktree`), literal full `BASE` SHA, write allowlist (`none` for Probe/Judge), frozen interfaces + 1-line invariant, exact `file:start-end` anchors, and the Driver-owned acceptance oracle.

## 4. Clipped Oracle, Parallel Audit, Cross-Family Escalation, Judge & Evolution
- Use completion summary by default (`t3_thread_read` only if truncated/crashed).
- For `Build`, run **in the same parallel tool turn**:
  1. `<BENCH> oracle --run <runId> --cmd "<oracle command>"` (hash-verifies oracle files, clips output to 20 lines, writes full log to temp)
  2. `<BENCH> audit --run <runId> --record --outcome <accepted|step0_stop|review_rejected|oracle_failed|escalated_inline|cancelled|provider_error> [--oracle-passed true|false] [--unresolved-doubts true|false]`
  For `Probe`/`Judge`, confirm `clean: true`.
- Read **every hand-written hunk** of `git diff <BASE>` **plus every newly created allowlisted file** and semantic generated/dependency diffs (`--stat` only for pure lockfile boilerplate). Verify every hunk maps to its named cause-site and inspect unresolved doubts.
- **Cross-Family Adversarial `Judge` (Strong-Judge Asymmetry, narrow trigger):** Dispatch a 1-turn read-only `Judge` on a **stronger or peer frontier model from a different family** (`opus@high` for Codex/Gemini diffs; `astra@high` for Claude/Gemini diffs — **never** review a stronger model with a weaker model). Trigger ONLY for consequential security, concurrency, schema/data migrations, public contracts, invariants the oracle cannot mechanically test, or when a worker needed ≥2 test-fix loops. Chunk diffs >500 LOC per module; pass diff + invariant + relevant callers/tests; act only on Tier 1/2 defects with `file:line` + concrete failing input.
- **Escalation Ladder (write attempts only):** A clean read-only Step-0 stop gets 1 amended dispatch; a 2nd stop → Driver takes over inline. On persistent provider HTTP 400 drops, never retry/compact the broken thread — serialize disk state into a fresh State Capsule. On 1 failed write attempt due to implementation (not a spec flaw), retry once on a **different model family** worker passing the failure trail before Driver takes over inline (and may restore `<allowlist>` from `<BASE>` and delete worker-created files).
- **Offline closed-loop evolution:** Never run `harvest`, `stats`, `advise`, `evolve`, `report`, `rework`, `replay`, or `sql` during an active coding task. Between tasks, record recurring verified Step-0/oracle traps via `<BENCH> lesson add --project <p> --rule "..." --run <runId> [--check "<cmd>"]` (cap 10/repo; retire stale rules); scheduled/weekly `harvest` + `stats` + `advise` + `evolve` drive evidence-backed upgrades.
