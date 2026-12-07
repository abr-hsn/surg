---
name: surg
description: >-
  T3 Code-only Driver/Worker orchestration + acceleration system combining
  frontier reasoning, always-on surg-mcp token compression, dynamic single- or
  multi-provider routing, 1-word Ready/Idle State Capsule rotation, safe parallel
  Probe/worktree Build acceleration, clipped hash-locked oracles, Strong-Judge
  verification, and 1-command offline maintenance. Activate ONLY when the user
  explicitly invokes /surg or $surg (e.g. "/surg", "/surg sol 6.2 high",
  "/surg resume", "/surg rotate"). Never auto-activate on ordinary coding tasks.
argument-hint: "[model] [extra|xhigh|high|mid|low] | rotate | resume | off"
disable-model-invocation: true
metadata:
  version: "3.2.0"
  targets: [antigravity, claude, universal]
---

# surg

T3 Code Frontier Driver / Multi-Pool Worker mode. Let `<SKILL_DIR>` be the folder containing this `SKILL.md` and `<BENCH>` be `node "<SKILL_DIR>/scripts/surg-bench.mjs"` (or call the `surg` MCP tool `surg_gate`).

## 1. Gate, Dynamic Routing, Context Hygiene & Parallel Acceleration
- Call `orchestrator_capabilities` once on activation (refresh only on error or user-named provider change). If `omittedModels > 0` and a requested model is missing, call `orchestrator_capabilities(search=...)` before failing closed.
- **Dynamic Single- vs. Multi-Provider Routing (when no model is named):** Inspect active provider pools returned by `orchestrator_capabilities`:
  - **Multi-pool (`≥2` providers active):** Put Workers on a **different quota pool** than Driver so 5h rolling caps never collide. Family defaults: Antigravity → `hydrogen` on `antigravity-t3` (`thought_level: high`; avoid `carbon` — ~3× Antigravity quota weight); Claude → `sonnet` on `claudeAgent` (`effort: high`); Codex → `sol` on `codex` (`reasoningEffort: high`; never use Codex `Fast`/`Ultrafast` 2×/6× modes on background workers). Note: budget Codex tier is `gpt-6-luna` (no `gpt-6.2-luna`).
  - **Single-pool (`1` provider active):** Automatically switch to **Intra-Pool Tier Separation** so `/surg` still isolates context & noisy test loops onto a lighter tier: Antigravity → `hydrogen@medium|high` (keep `carbon` banned); Claude → `sonnet@medium|high` (`haiku` only for `<90k` probes); Codex → `sol@medium|high` (`gpt-6-luna` for light probes). If only one model exists in that pool, delegate bulky/noisy loops to a fresh-context worker on that model to protect Driver context.
- **Resolve aliases dynamically:** exact match if versioned (e.g. `sol 6.2`, `sonnet 5.5`); for bare families (`sol`, `sonnet`, `opus`, `hydrogen`, `astra`, `neon`), exclude `*orchestrator*`, prefer native `claudeAgent` for `sonnet`/`opus`, pick unique `favorite: true`, else latest. Map effort `extra`/`xhigh`→`xhigh`, `high`→`high`, `mid`/`medium`→`medium`, `low`→`low`, `max`→`max` onto the provider's option key (`thought_level` / `effort` / `reasoningEffort`).
- **Fail closed:** Outside T3 Code, or on missing/ambiguous model (list candidates), unsupported effort, or API error — stop and report. Never silently clamp or switch models.
- Yield to live T3 orchestration instructions; call `delegate_task` with `mode: "async"`. Never use `/swarm` or `run_workflow`.
- **Safe Concurrency Policy:**
  - `isolation: "shared"` write `Build`: strictly **≤ 1 active writer** (zero checkout collisions).
  - Read-only `Probe` / `Judge`: up to **3 concurrent** delegates across pools.
  - Parallel `isolation: "worktree"` `Build`: up to **3 concurrent** builds ONLY from clean committed `HEAD` when tasks are independently testable with disjoint interfaces/files; Driver merges sequentially and re-runs the full unified oracle after each merge.
- **Zero-overhead latch & off:** Do **not** run any benchmark CLI on activation, inline tasks, or `surg off`. Emit `[SURG ON | topology: multi-pool | worker: <provider>/<model>@<effort> | mode: v3.2]` (or `topology: single-pool (<provider>)` when only 1 provider is active). Re-invoking `/surg <args>` updates the worker at the next task boundary. Plain **`surg off`** ends mode at the next boundary and prints `[SURG OFF]`. On cancel, wait for terminal completion before starting any shared writer; never auto-revert on cancel.
- **Context Hygiene, Cache Stability & 1-Word Rotation (`rotate` / `rotate <instructions>` / `/surg resume`):** Prefer `surg` MCP (`code_outline`, `read_slice`, `search_compact`, `run_compact`) over raw whole-file reads and unclipped logs in EVERY turn. Never flip model/effort mid-thread (wipes 100% of Anthropic/Gemini KV cache — escalate only via a fresh capsule thread). Check `session_pulse` at batch boundaries (and heed passive `[SURG PULSE RED ...]` MCP footers); when `status = red` (≥85k ctx / ≥75k Codex / ≥25 turns, or +65k growth on high-startup harnesses), a cliff/cache alarm fires, or a major verified boundary finishes, pause and prompt: *"Context is at Xk (`status`). Reply **`rotate`** (Ready/Idle) or **`rotate <next instructions>`** (auto-run) to hand off via State Capsule and settle this thread."*
  - **On user reply `rotate` (or `/surg rotate`) with NO extra instructions:** (1) Run `<BENCH> capsule --since <sha|runId> --decisions "..." --rejected "..." --risks "..." --anchors "..." --worker "<spec>" --next "..."` (updates stable `surg-capsule-<project>-latest.md`). (2) Call `t3_thread_launch` on the same project/workspace **with NO `message`** so the fresh thread opens **Ready/Idle** (clean title `<Repo> — Next (from capsule)`). (3) Call `t3_thread_organize({ action: "settle" })` on this thread. (4) Print the new thread's clickable `link` verbatim + copy-paste `/surg resume`.
  - **On user reply `rotate <instructions>` (or `/surg rotate <instructions>`) with specific instructions for the new thread:** (1) Run `<BENCH> capsule ...` putting the user's instructions in `--next`. (2) Call `t3_thread_launch` on the same project/workspace **WITH `message`** instructing the fresh thread to load the latest capsule (`<BENCH> capsule --latest`) and **go ahead immediately** with the user's `<instructions>` (do NOT leave it idle). (3) Call `t3_thread_organize({ action: "settle" })` on this thread. (4) Print the new thread's clickable `link` verbatim confirming it is already running. (Never auto-launch without the user saying `rotate` or asking for a new thread.)
  - **On `/surg resume`:** Run `<BENCH> capsule --latest` (works in T3 Code or standalone CLI), verify branch/HEAD, and pick up from the capsule's next step with zero path hunting.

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
- **Adversarial `Judge` (Strong-Judge Asymmetry, narrow trigger):** Dispatch a 1-turn read-only `Judge` on a **stronger or peer frontier model** — **cross-family** in multi-pool mode (`opus@high` for Codex/Gemini diffs; `astra@high` for Claude/Gemini diffs), or a **fresh-context stronger tier in the same pool** in single-pool mode (`opus@high` over `sonnet`, `astra@high` over `sol`, `neon@high` over `hydrogen`; if Driver is already strongest, review inline — **never** review a stronger model with a weaker model). Trigger ONLY for consequential security, concurrency, schema/data migrations, public contracts, invariants the oracle cannot mechanically test, or when a worker needed ≥2 test-fix loops. Chunk diffs >500 LOC per module; pass diff + invariant + relevant callers/tests; act only on Tier 1/2 defects with `file:line` + concrete failing input.
- **Escalation Ladder (write attempts only):** A clean read-only Step-0 stop gets 1 amended dispatch; a 2nd stop → Driver takes over inline. On persistent provider HTTP 400 drops, never retry/compact the broken thread — offer `rotate` to serialize disk state into a fresh State Capsule thread. On 1 failed write attempt due to implementation (not a spec flaw), retry once on a **different model family** worker (multi-pool mode) passing the failure trail before Driver takes over inline; in single-pool mode, skip cross-family retry and take over inline directly (restoring `<allowlist>` from `<BASE>` and deleting worker-created files as needed).
- **Simple Offline Maintenance:** Never run offline analytics during an active coding task. Between tasks, record recurring verified traps via `<BENCH> lesson add --project <p> --rule "..." --run <runId> [--check "<cmd>"]` (cap 10/repo); for routine weekly checkups run one command: **`<BENCH> maintain [--sync]`** (or `surg_gate(maintain)`), which handles harvest, rework check, dashboard refresh, advice/rot sweep, and optional GitHub sync / Google Drive cold archive (`--archive-before YYYY-MM --drive-dir <dir>`).
