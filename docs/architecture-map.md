# `surg` Architecture Map — Technical Specification for External Deep-Research Review

- **System:** `surg` v3.2 (commit `411a046`, 2026-12-08)
- **Repository:** `D:\06-ABR\DEV\surg` (`github.com/abr-hsn/surg`)
- **Runtime:** Node.js 24+ built-ins only (`node:sqlite`, `node:zlib`, `node:crypto`, `node:child_process`, `node:fs`) — **zero external npm dependencies**
- **Host Environment:** T3 Code multi-provider orchestrator + Skillshare global sync across **Google Antigravity**, **Claude Code**, and **OpenAI Codex**
- **Purpose of This Document:** Complete, ground-truthed architectural specification + live production telemetry snapshot so an independent deep-research agent can audit design choices, uncover blind spots, critique statistical/economic assumptions, and recommend v3.3+ improvements.

---

## 1. Executive Summary & Design Thesis

`surg` is a **quota-multiplication and reliability harness** for subscription-capped frontier coding agents running inside T3 Code (with graceful standalone CLI degradation). Its core thesis is that **context engineering is a prerequisite for multi-model routing leverage**, and that most wasted subscription quota in real coding workflows comes from four compounding leaks:

1. **Marathon context burn ($O(N^2)$ input growth + context rot):** Re-sending 150k–550k token histories on every tool step even at ~95% prompt cache hits, crossing provider pricing cliffs (e.g., OpenAI 272k `2x/1.5x`, Haiku 100k `5x`), and degrading reasoning accuracy.
2. **Unclipped tool I/O floods:** Whole-file reads, unbounded greps, and raw compiler/test logs dumping tens of thousands of tokens directly into the reasoning ("Driver") thread.
3. **Provider quota collision & mismatched model tiers:** Running noisy edit→build→test loops on the same frontier model and 5-hour rolling quota pool used for root-cause diagnosis.
4. **Silent worker drift & reward hacking:** Delegated workers editing out-of-scope files, mutating git index/oracles, inserting `.skip`/`@ts-ignore`/`sleep`/empty `catch` hacks, or spinning into upstream HTTP 400 drops.

`surg` addresses these through a **3-layer architecture**:
- **Layer 1 (Always-On MCP):** `surg-mcp.mjs` — terse (<750-token schema) stdio MCP server for bounded code/command I/O, startup-aware context pulse checks, and passive red-zone rotation alerts.
- **Layer 2 (Active Orchestration Protocol):** `SKILL.md` + `references/worker.md` + `rules/surg-hygiene.md` — explicit `/surg` Driver/Worker protocol with dynamic single- vs. multi-pool routing, Step-0 consumer verification, hash-locked clipped oracles, Strong-Judge Asymmetry, and 1-word State Capsule rotation (`rotate` / `rotate <instructions>` / `/surg resume`).
- **Layer 3 (Zero-Overhead Gate & Out-of-Band Telemetry Engine):** `surg-bench.mjs` — O(1) hot-path git/oracle/anti-hack safety gates (~20–35ms, never opening SQLite during active tasks) paired with an out-of-band 3-harness log harvester, git-synced monthly JSONL shards, local `node:sqlite` cache, Wilson 95% CI advisor, 14-day git rework detector, and Google Drive gzip cold archiver.

---

## 2. System Topology & 3-Layer Architecture

```mermaid
flowchart TD
    User["User in T3 Code / CLI"]

    subgraph L1["Layer 1: Always-On MCP Server (surg-mcp.mjs, 899 LOC)"]
        MCP_IO["Bounded I/O Tools\ncode_outline · read_slice\nsearch_compact · run_compact"]
        MCP_PULSE["Context Guard\nsession_pulse + 30s throttled\npassive RED/CLIFF footer"]
        MCP_GATE["surg_gate\n12-action allowlisted CLI wrapper"]
    end

    subgraph L2["Layer 2: Active /surg Protocol (SKILL.md + worker.md)"]
        DRIVER["Frontier Driver Thread\nDiagnosis · Invariants · Oracles\nDiff Audit · Merges"]
        ROUTER["Dynamic Topology Router\nMulti-Pool (>=2 providers) vs\nSingle-Pool Tier Separation"]
        WORKERS["Delegated T3 Workers (async)\nProbe (<=3) · Shared Build (<=1)\nWorktree Build (<=3) · Strong Judge"]
        ROTATE["State Capsule Rotation\nrotate (Ready/Idle) |\nrotate <instructions> (Auto-Run) |\n/surg resume"]
    end

    subgraph L3["Layer 3: Gate & Telemetry Engine (surg-bench.mjs, 4803 LOC)"]
        HOT["O(1) Hot-Path Gates\nbaseline · oracle · audit --record\nrecon · capsule"]
        COLD["Offline Analytics (maintain)\nharvest · rework · stats\nadvise · evolve · report · archive"]
    end

    subgraph STORE["Persistence & External Planes"]
        LOGS["Local Harness JSONL Logs\nAntigravity · Claude · Codex"]
        TEMP["OS Temp\nRaw command logs\nsurg-capsule-<proj>-latest.md"]
        SHARDS["Git-Synced Telemetry Store\nevents/<host>-YYYY-MM.jsonl\nbaselines/<runId>.json · rates.json"]
        SQLITE["Local Rebuildable Cache\nsurg.sqlite (node:sqlite)"]
        DRIVE["Cold Archive\nGoogle Drive .jsonl.gz + .sha256"]
    end

    User --> DRIVER
    DRIVER --> MCP_IO
    DRIVER --> MCP_PULSE
    DRIVER --> MCP_GATE
    DRIVER --> ROUTER --> WORKERS
    DRIVER --> ROTATE
    WORKERS --> MCP_IO
    MCP_GATE --> HOT
    MCP_GATE --> COLD
    MCP_PULSE -. reads newest mtime log .-> LOGS
    MCP_IO -. raw logs .-> TEMP
    HOT -- writes JSON snapshot & appends 1 JSONL line --> SHARDS
    HOT -- writes latest capsule --> TEMP
    COLD -- harvests & deduplicates --> LOGS
    COLD -- incremental ingest --> SQLITE
    SHARDS <--> SQLITE
    COLD -- yearly prune + rollup --> DRIVE
```

### Repository & Packaging Inventory

| File | LOC | Role |
|---|---:|---|
| `skills/surg/scripts/surg-mcp.mjs` | 899 | Zero-dependency JSON-RPC 2.0 stdio MCP server (6 tools + passive pulse guard) |
| `skills/surg/scripts/surg-mcp.test.mjs` | 219 | Unit & stdio JSON-RPC integration tests (6 test cases) |
| `skills/surg/scripts/surg-bench.mjs` | 4,803 | Hot-path git/oracle/anti-hack gates + 3-harness harvester + SQLite analytics + HTML dashboard + gzip archive |
| `skills/surg/scripts/surg-bench.test.mjs` | 1,080 | End-to-end tests across baseline/audit/harvest/rework/advise/evolve/archive/startup-bloat (11 test cases) |
| `skills/surg/scripts/deep-research.mjs` | 143 | Gemini Interactions REST API (`v1beta/interactions`) runner for external Deep Research reviews |
| `skills/surg/SKILL.md` | 62 | Driver orchestration contract (`disable-model-invocation: true`, explicit `/surg` only) |
| `skills/surg/references/worker.md` | 43 | Worker contract read on Turn 1 of every `Probe`, `Build`, and `Judge` dispatch |
| `rules/surg-hygiene.md` | 4 | Minimal standalone always-on rule snippet for non-`abstack` setups |
| `.antigravity-plugin/plugin.json` | 22 | Native Antigravity plugin manifest |
| `.claude-plugin/plugin.json` | 9 | Native Claude Code plugin manifest |
| `.codex-plugin/plugin.json` | 30 | Native OpenAI Codex plugin manifest (`skills: "./skills/"`) |
| `docs/user-manual.html` + `docs/index.html` | 879 | Standalone interactive HTML user manual (GitHub Pages redirect via `index.html`) |
| `docs/research/*` | 712 | Prior research prompt, Gemini Deep Research synthesis report, and v3.1/v3.2 knowledge base |

> **Packaging Note:** There is intentionally **no root `plugin.json`** because Codex bypasses `.codex-plugin/plugin.json` hooks when a root `plugin.json` is present (`openai/codex#39895`). Distribution runs via Skillshare tracked repo (`_surg` synced to `antigravity`, `claude`, `universal`), while T3 Code mounts `surg-mcp.mjs` as a global stdio MCP server.

---

## 3. Layer 1 Deep Dive: Always-On MCP Server (`surg-mcp.mjs`)

### 3.1 Tool Surface & Schema Budget
`surg-mcp.mjs` exposes exactly **6 terse tools** (`~471` measured tokens upper bound, well under the `<750`-token design budget) over newline-delimited JSON-RPC 2.0 stdio (`protocolVersion` negotiation: `2024-11-05`, `2025-03-26`, `2025-06-18`):

| Tool | Mechanism | Output Cap / Compression |
|---|---|---|
| `code_outline` | Regex + brace-tracking symbol extractor across JS/TS, C/C++, Python, Go, Rust, Java/C#, Markdown headings; also summarizes directories (depth-limited, ignores `node_modules`/`.git`/`build`/`dist`). | Default `80` symbols (`10x–30x` smaller than whole-file reads). |
| `read_slice` | Exact line range (`start_line..end_line`) or named `symbol` body lookup using `extractSymbols`. | Hard-capped `<=250` lines per call. |
| `search_compact` | File-grouped regex/literal search (native `rg` when available, JS fallback otherwise) with clipped matching lines. | Default `40` hits (hard max `100`), grouped by file. |
| `run_compact` | Executes build/test/CLI command (`timeout_ms`, default 180s), strips ANSI codes, deduplicates repeated warnings, and filters by `auto`/`test`/`build`/`raw_tail`. | Always writes **full raw log to OS temp** (`log=<path>`) and returns exit code + `<=35` high-signal lines (`60–95%` noise reduction, fully reversible). |
| `session_pulse` | Reads newest local harness transcript (`~/.t3/.../transcript.jsonl`, `~/.claude/projects/*.jsonl`, `~/.codex/sessions/*.jsonl`), evaluates context budget, and queries active project gotchas (`surg-bench.mjs lesson list`). | `<10ms` transcript parse; emits status, Turn-1 startup vs. delta growth, cache hit %, alarms, action, and up to 6 project gotchas. |
| `surg_gate` | Thin allowlisted subprocess wrapper around `surg-bench.mjs`. | Strict 12-action allowlist: `recon`, `baseline`, `oracle`, `audit`, `capsule`, `maintain`, `archive`, `stats`, `advise`, `evolve`, `lesson`, `rework`. Rejects arbitrary commands (e.g., `git-sync`, `sql`). |

### 3.2 Startup-Aware `evaluatePulse` Thresholds & Alarms
Because empirical telemetry showed massive Turn-1 startup variance across providers (`14.8k` Antigravity vs. `32.6k` Codex vs. `74.5k` Claude), `evaluatePulse` tracks both absolute context (`last_ctx_k`) and Turn-1 baseline/growth (`startup_ctx_k`, `delta_ctx_k = last_ctx_k - startup_ctx_k`):

| Harness Profile | Condition | Yellow | Red (Rotate Trigger) |
|---|---|---|---|
| **Standard / Lean Startup** (Antigravity `~15–18k`, or legacy `startupCtx=null`) | Default EOQ | `last >= 55k` or `turns >= 15` | `last >= 85k` or `turns >= 25` |
| **Codex** (`harness=codex` or `gpt-6.2`/`gpt-6-astra`/`gpt-6-sol`) | Pre-cliff protection | `last >= 55k` or `turns >= 15` | **`last >= 75k`** or `turns >= 25` |
| **High-Startup Non-Codex** (`startupK >= 45k`, e.g., Claude `55–78k` Turn 1) | Growth + hard ceiling | `delta >= 35k` or `last >= 110k` or `turns >= 15` | `delta >= 65k` or `last >= 150k` or `turns >= 25` |

**Active Alarms:**
- `STARTUP_BLOAT`: `startupK >= 45k` — flags Turn-1 MCP/plugin/handoff bloat.
- `CACHE_THRASH`: `turns >= 3 && cache_hit_pct < 70%` — detects prefix invalidation, mid-thread effort/model flips, or >5m Anthropic TTL expiry.
- `CLIFF_272K`: Codex/GPT-6.2 `lastK >= 250k` (approaching OpenAI's 272k `2x` input / `1.5x` output cliff).
- `CLIFF_100K`: Claude Haiku `lastK >= 90k` (approaching Haiku's 100k `5x` cliff).
- `CARBON_3X_QUOTA`: Antigravity `gemini-4-carbon` (quota weight 3.0 = ~4× Neon / ~8× Hydrogen).

### 3.3 Passive Red-Zone Protection (`getPassivePulseFooter`)
To eliminate the observed failure mode where agents forget to call `session_pulse` and drift to `200k–549k`:
- On every successful non-`session_pulse` `tools/call` in `handleMessage`, `surg-mcp.mjs` checks a **30-second throttled cache** (`passivePulseCache`).
- It inspects the newest local transcript ONLY if modified within the last **180 seconds** (preventing stale logs from firing during offline tests/idle calls; opt-out via `SURG_DISABLE_PASSIVE_PULSE=1`).
- In `green`/`yellow` states with no critical alarm, it appends **0 bytes**.
- In `red` state (or `CLIFF_*` / `CARBON_3X_QUOTA`), it appends a single compact line:
  `[SURG PULSE RED | 195.7k (+178k from 17.7k) · 75t | Pause at next clean boundary and offer 'rotate' or 'rotate <next task>']`

---

## 4. Layer 2 Deep Dive: Active `/surg` Orchestration Protocol

### 4.1 Activation, Topology Routing & Concurrency Invariants
- **Zero-overhead latch:** Explicit user invocation only (`disable-model-invocation: true`). No benchmark CLI runs on activation, inline tasks (`<=3 files`, `<=~80 LOC`, no noisy loop), or `surg off`.
- **Capability discovery:** Calls `orchestrator_capabilities` once per thread; refreshes only on error or provider change. Fails closed on missing/ambiguous models or unsupported effort levels — never silently clamps or switches models.
- **Dynamic 1/N-Provider Topology:**
  - **Multi-pool (`>=2` active providers):** Places Workers on a **separate quota pool** from Driver so 5-hour rolling limits never collide. Defaults: Antigravity → `hydrogen@high` (`carbon` banned); Claude → `sonnet@high`; Codex → `sol@high` (`Fast`/`Ultrafast` 2×/6× banned; budget probe tier is `gpt-6-luna`).
  - **Single-pool (`1` active provider):** Falls back to **Intra-Pool Tier Separation** (frontier Driver → lighter-tier fresh-context Worker: `hydrogen@medium|high`, `sonnet@medium|high`, `haiku` `<90k` probes only, `sol@medium|high` / `gpt-6-luna`).
- **Safe Concurrency Caps:**
  - `isolation: "shared"` write `Build`: strictly **`<=1` active writer** (prevents checkout races).
  - Read-only `Probe` / `Judge`: **`<=3` concurrent** across pools.
  - `isolation: "worktree"` write `Build`: **`<=3` concurrent** ONLY from clean committed `HEAD` with disjoint files/interfaces; Driver merges sequentially and re-runs the unified oracle after each merge.

### 4.2 End-to-End Driver/Worker Execution Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant D as Frontier Driver
    participant B as surg-bench (O(1) Gate)
    participant W as Async Worker (Build/Probe)
    participant J as Strong Judge (Cross-Family)

    U->>D: /surg + task
    D->>B: recon --cwd <repo> (cold start, <=35L + gotchas)
    D->>D: Root-cause diagnosis, 1-line invariant, write allowlist, oracle authoring
    D->>B: baseline --mode build --allow ... --oracle ... [--require ...]
    B-->>D: {ok:true, runId, baseSha, oracleHashes} (or fail-closed -> stay_inline)
    D->>W: delegate_task(mode=async, isolation=shared|worktree, worker.md + brief)
    W->>W: Step 0 read-only + consumer check
    alt Spec conflict or out-of-allowlist needed
        W-->>D: STATUS: step0_stop (0 edits)
    else Spec valid
        W->>W: Bounded edits + run_compact (2-repeat breaker, 25-turn soft cap)
        W-->>D: Asymmetric report (<=40L green or <=30L tail failed)
    end
    par Parallel Verification Turn
        D->>B: oracle --run <runId> --cmd "<oracle>" (hash-verified, 20L tail)
        D->>B: audit --run <runId> --record --outcome ... (allowlist/index/forbidden/tamper)
    end
    D->>D: Read every hand-written diff hunk + newly created allowlisted files
    opt High-risk change or >=2 fix loops
        D->>J: 1-turn read-only Judge (stronger/peer cross-family model)
        J-->>D: Concrete Tier 1/2 defects (file:line + failing input) or NO FINDINGS
    end
    alt Write failed (implementation error)
        D->>W: 2nd-strike retry on different model family (multi-pool) -> else inline takeover
    end
    D-->>U: Verified result (or pause + offer rotate if PULSE RED)
```

### 4.3 Intelligence-First Effort Curves & Escalation Ladder
- **Flat-curve slices** (boilerplate, CRUD, UI wiring, test scaffolding, mechanical refactors): `medium` effort (or `low -> high` cascade on deterministic failure).
- **Steep-curve slices** (unfamiliar root cause, ABI/SDK headers, multi-file invariants): `high`/`xhigh`. Never push a mid-tier model to `xhigh`/`max` (escalate the model instead); ban `max` on routine builds (overthinking degrades pass rate).
- **Strong-Judge Asymmetry:** Never review a stronger model's diff with a weaker model. Multi-pool pairs `opus@high` over Codex/Gemini and (as of `411a046`) `astra@high` over Claude/Gemini; single-pool pairs a fresh-context stronger tier (`opus` > `sonnet`, `astra` > `sol`, `neon` > `hydrogen`). *(Post-review: `astra@high` retired as Judge in favour of `sol@medium`; see §8.)* Chunks diffs >500 LOC per module.
- **Escalation Ladder (writes only):**
  1. Clean `step0_stop` → 1 amended brief → 2nd stop → Driver inline.
  2. Implementation failure → 1 cross-family retry with failure trail (multi-pool) → Driver inline (single-pool skips cross-family retry).
  3. Persistent provider HTTP 400 drops → never retry/compact broken thread → offer `rotate` via State Capsule.

### 4.4 State Capsule Thread Rotation (`rotate` / `rotate <instructions>` / `/surg resume`)

```mermaid
stateDiagram-v2
    [*] --> ActiveThread
    ActiveThread --> PulseRed: session_pulse RED, passive MCP footer, or batch boundary
    PulseRed --> AskUser: Pause and prompt for rotate
    AskUser --> ReadyIdle: User replies "rotate" (no instructions)
    AskUser --> AutoRun: User replies "rotate [instructions]"
    ReadyIdle --> CapsuleSaved1: surg-bench capsule (writes latest pointer)
    CapsuleSaved1 --> NewIdleThread: t3_thread_launch (NO message) + settle old thread
    NewIdleThread --> Resumed: User opens link and sends "/surg resume"
    AutoRun --> CapsuleSaved2: surg-bench capsule (--next instructions)
    CapsuleSaved2 --> NewRunningThread: t3_thread_launch (WITH message) + settle old thread
    NewRunningThread --> ActiveThread: Loads latest capsule and executes immediately
    Resumed --> ActiveThread: Loads latest capsule and verifies branch/HEAD
```

---

## 5. Layer 3 Deep Dive: Safety Gates & Telemetry Engine (`surg-bench.mjs`)

### 5.1 O(1) Hot-Path Safety Gates (Never Opens SQLite)
During an active coding task, only `baseline`, `oracle`, `audit --record`, `recon`, and `capsule` run on the hot path (~20–35ms each, 1.1s median CLI runtime including git/oracle execution):

1. **`baseline` (`cmdBaseline`):**
   - Fails closed (`recommendation: "stay_inline"`) on non-git repos, unborn `HEAD`, unmerged paths, or `git add -N` index errors.
   - Captures non-destructive working-tree `baseSha` via `git stash create` (falls back to `HEAD` when tracked tree is clean).
   - Snapshots tracked status (`git status --porcelain=v1 -uall -z`), staged index entries (`git diff --cached --raw -z`), and SHA-256 hashes of all `--oracle` files plus up to 500 pre-existing untracked files.
   - Enforces `--require "<paths>"` pre-flight check (fails closed with `preflight_missing_paths` if cited SDK headers/files do not exist on disk).
   - Writes `baselines/<runId>.json` (~2 KB).
2. **`oracle` (`cmdOracle`):**
   - Re-hashes every `--oracle` file against `baselines/<runId>.json` **before** running the command (catches oracle tampering immediately).
   - Executes oracle command, writes complete raw output to OS temp, and returns exit code + clipped tail (default 20 lines).
3. **`audit [--record]` (`cmdAudit` + `cmdRecord`):**
   - Computes exact tracked deltas (`git diff --numstat -z <baseSha>`), new untracked files, modified/deleted pre-existing untracked files, and staged index mutations (`indexMutated`).
   - Verifies allowlist compliance (`outOfAllowlist`; for `Probe`/`Judge`, **any** touched file or index mutation fails `clean: false`).
   - Flags unallowlisted test-infrastructure edits via `TEST_INFRA_RE` (`conftest.py`, `pytest.ini`, `jest/vitest/playwright/cypress.config.*`, `package.json`, `pyproject.toml`, `tsconfig.json`, `CMakePresets.json`, `.github/workflows/*`).
   - Scans added diff lines (`git diff -U0`) and all new/modified untracked files against 4 hardened anti-reward-hacking `FORBIDDEN_RULES`:
     - `test-skip`: `.skip`/`.only`, `xit`/`xtest`/`xdescribe`, `test.fixme`, `pytest.mark.skip/skipif/xfail`, `unittest.skip`, `GTEST_SKIP`, `QSKIP`, `t.Skip`, `#[ignore]`.
     - `ts-suppress`: `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, `eslint-disable`, `# noqa`, `# type: ignore`, `NOLINT`, `#pragma warning(disable`.
     - `sleep-hack`: `time.sleep`, `asyncio.sleep`, `Thread.sleep`, `new Promise(...setTimeout`.
     - `empty-catch`: `catch (...) {}` / `catch {}`.
   - With `--record`, appends **one JSON line** directly to `events/<host>-YYYY-MM.jsonl` (O(1) append, zero SQLite lock).

### 5.2 Out-of-Band Telemetry Pipeline & Storage Schema

```mermaid
flowchart LR
    A["Antigravity Logs\n~/.t3/.../transcript.jsonl"] --> H["surg-bench harvest\n(dedup + normalize +\noverhead tagging +\nFEU & cost pricing)"]
    C["Claude Code Logs\n~/.claude/projects/*.jsonl"] --> H
    X["Codex Logs\n~/.codex/sessions/*.jsonl\n+ archived_sessions"] --> H
    H --> SH["Append-Only Shards\nevents/<host>-YYYY-MM.jsonl\n(git-synced, conflict-free)"]
    G["Hot-Path Gates\naudit --record · lesson · replay"] --> SH
    SH --> DB["Local SQLite Cache\nsurg.sqlite\n(_ingest_state incremental sync)"]
    DB --> M["1-Command maintain [--sync]\n1. harvest\n2. 14d git rework check\n3. HTML dashboard\n4. stats/advise/evolve digest\n5. optional Drive .jsonl.gz + git push"]
```

**Harness-Specific Harvester Normalizations:**
- **Claude Code:** Deduplicates multi-chunk streaming assistant messages by `message.id`, preserves separate 5m vs. 1h `cache_creation` token buckets, and parses tool calls to flag `surg-bench.mjs` overhead.
- **OpenAI Codex:** Filters Codex Desktop 0-token mirror files, ingests both live `sessions/` and `archived_sessions/`, converts cumulative `total_token_usage` / `last_token_usage` into per-turn deltas (splitting cached vs. uncached input), and captures `rate_limits` primary (5h) and secondary (7d) percentages.
- **Google Antigravity:** Parses `PLANNER_RESPONSE` (`DONE`) records, resolves project attribution from tool-call file arguments (`inferProjectFromAgyToolCalls`, fixing content-body false attribution), and splits model effort suffixes (e.g., `gemini-4-neon-high`).

**SQLite Schema (`surg.sqlite`, `SCHEMA_VERSION = 3`):**
- `_ingest_state` / `_harvest_state` — file size/mtime/line watermarks for incremental idempotent sync.
- `sessions` — optional explicit session lifecycle records (`session-start` / `session-end`). *(Note: `report` now computes distinct harvested sessions directly from `llm_turns` when `sessions` is empty.)*
- `tasks` + `v_tasks` view (merges `annotations` patches) — `/surg` run ledger (`run_id`, `mode`, `task_kind`, `outcome`, driver/worker specs, `oracle_passed`, `oracle_tampered`, `allowlist_violations`, `index_mutated`, `forbidden_hits`, `unresolved_doubts`, LOC deltas, attributed tokens, `rework_within_14d`).
- `llm_turns` — normalized per-turn usage across all 3 harnesses (`input_tokens`, `cache_read_tokens`, `cache_write[_5m|_1h]_tokens`, `output_tokens`, `thinking_tokens`, `is_bench_overhead`, `bench_call_kind` [`gate` vs `telemetry`], `matched_run_id`, `rate_limit_primary/secondary_pct`, `quota_feu`).
- `annotations` — post-hoc quality/regression/token overlays without mutating append-only shards.
- `lessons` — ACE playbook rules (cap `10` active/project, `45`-day staleness sweep via `advise`).
- `replay_runs` — paired benchmark records (`replay compare`) to verify skill/prompt changes without confounding task drift.

### 5.3 Heisenbench-Proof Overhead & Cliff-Aware Quota/FEU Economics
- **Overhead separation:** Turns matching `surg-bench.mjs` (`BENCH_CALL_RE`) are flagged `is_bench_overhead = 1` and split into `gate` (`baseline|audit|oracle|capsule|recon`) vs. `telemetry` (everything else). Reports always display Net, Gate Overhead, Telemetry Overhead, and Gross separately.
- **Cliff-Aware FEU Proxy (`computeQuotaFeuProxy`):** Normalizes heterogeneous models to **Claude Opus 5.5 (`1.0`)** with output weighted `5x` input, provider-specific cache multipliers (`0.05` standard, `0.025` Fable, `0.1` Haiku/Luna; `1.25x`/`2.0x` Anthropic 5m/1h cache write; `1.0x` Gemini/Codex implicit cache), and cliff multipliers (`inCliff=2.0 / outCliff=1.5` for GPT-6.2/Sol/Astra `>272k`; `5.0x` for Haiku `>100k`):
  - `gemini-4-carbon`: `3.0` | `claude-fable`, `gpt-6.2-astra`, `gpt-6-astra`: `2.0` | `claude-opus`, `gpt-6.1-terra`: `1.0` | `gemini-4-neon`: `0.75` | `claude-sonnet`, `gpt-6.2-sol`, `gpt-6.1-sol`: `0.5` | `gemini-4-hydrogen`: `0.38` | `codex-auto-review`: `0.1` | `claude-haiku`, `gpt-6-luna`: `0.025`.

### 5.4 Statistical Gating & Self-Evolution (`advise`, `evolve`, `rework`)
- **Wilson 95% CI Routing Gate:** Requires `n >= 10` write builds per worker arm before emitting non-abstain routing advice. Promotes `proven_safe` only when `safetyClean` AND `Wilson 95% LCB >= 80%`; flags `underperforming` when `UCB < 75%`.
- **14-Day Rework Detection (`rework`):** Inspects git history for 14 days after each `accepted` run to detect follow-up fix/revert commits touching the same files.
- **Startup-Bloat Advisor (`advise`):** Flags harnesses with `sessions >= 3` and Turn-1 median `>= 30k` (`medium` at 30–49k, `high` at `>= 50k`).
- **Human-Approved Evolution (`evolve`):** Groups historical cohorts by `skill_version`, pairs with `replay` sets, and outputs `[P0]/[P1]` proposals for human review — never auto-mutates prompts.

---

## 6. Live Production Telemetry Snapshot (2026-12-08)

Harvested from `D:\06-ABR\DEV\abstack-telemetry` (**202 distinct sessions** with ≥1 context-carrying turn — 248 raw session IDs, the other 46 are Codex sessions logging only zero-context records; **6,949 total turns**, **24 `/surg` tasks** across `Probar` [C++/Adobe Illustrator plugin] and `fiction-pro`):

### 6.1 Global Health & Cohort Progression (`v1.1.0` → `v3.2.0`)
- **Gross Overhead:** **`0.81%`** (`0.08%` safety gates [5 turns], `0.73%` telemetry [49 turns]), median CLI runtime **`1.1s`**.
- **Prompt Cache Read Share:** **`94.8%`** overall (`97.0%` Claude, `96.5%` Codex, `93.9%` Antigravity) across 6,895 net turns (`1,222.34M` total net tokens).
- **14-Day Rework:** `0/4` mature runs (`0%`, insufficient `n`).

| Cohort | Tasks | Write Builds | Write Quality (Wilson 95% CI) | Med Driver Tok | Med Worker Tok | Safety Catches |
|---|---:|---:|---|---:|---:|---:|
| `v1.1.0` | 7 | 4 | `75.0%` `[30.1%–95.4%]` | `1.04M` | `5.52M` | 0 |
| `v3.2.0` | 17 | 7 | **`85.7%`** `[48.7%–97.4%]` | `1.07M` | **`1.75M` (−68%)** | **3 runs flagged** *(22 flagged files/lines: 13 allowlist, 8 forbidden, 1 oracle tamper — all 3 runs still recorded `accepted`; see §8)* |

### 6.2 Worker Breakdown & Reliability
- **`claudeAgent/claude-sonnet-5-5@high`:** `5/5` (**100%** pass on builds), median duration `469.4s`.
- **`codex/gpt-6.2-sol@high`:** `3/9` (`33.3%` dispatch-to-green; `66.7%` write quality when writing) — dragged down by **3 upstream `provider_error` drops** (1 rescued via audit), 2 `step0_stop` catches, and 1 inline escalation. On Dec 7, switching to `claude-sonnet-5-5@high` after a Codex `provider_error` immediately went `4/4` accepted.

### 6.3 Per-Provider Context Lifecycle & Turn-1 Startup Bloat Anatomy

| Provider | Sessions | Net Turns | Turn-1 Med (Max) | Avg Ctx / Turn | Peak Med (Max) | `>=85k` / `>=200k` / `>=272k` | Primary Bloat Driver |
|---|---:|---:|---:|---:|---:|---:|---|
| **Antigravity** | 111 | 4,285 | **`14.8k`** (`67.6k`; Neon `17.8k`) | **`198.5k`** | `168.4k` (**`549.2k`**) | `83 / 42 / 30` | **Marathon threads** (max 727 turns); startup is lean because heavy MCPs are lazy-loaded. |
| **Codex** | 39 | 1,118 | **`32.6k`** (`51.9k`; Sol `34.2k`) | `107.5k` | `87.6k` (**`312.1k`**) | `22 / 1 / 1` | Live 36.2k Turn-1 anatomy: `<skills_instructions>` **`~10.1k`** (Codex plugins + stale `~/.agents/skills/synced`), `additional_tools` `~8.0k`, `base_instructions` `~7.0k`, `AGENTS.md` `~4.5k`, `MEMORY_SUMMARY` `~2.9k`. |
| **Claude** | 52 | 1,492 | **`74.5k`** (**`103.1k`**; Opus `76.9k`, Sonnet `57.5k`) | `161.6k` | `138.7k` (**`365.5k`**) | `39 / 11 / 6` | Live 55.8k clean Turn-1 anatomy: 17 built-in eager tool schemas **`~20.6k`**, 52-skill listing **`~13.3k`** (includes claude.ai synced skills & plugins; cleaning 7 crashed `.staging` copies cut Skillshare's Claude max from `115.7k` to `75.0k`), system+agents `~8.8k`, 116 deferred-tool index `~6.7k`. T3 provider handoff (`full_thread_summary`) adds **`+14.9k`** (pushing Turn 1 to `87.9k`). |

---

## 7. Known Architectural Tensions & Review Questions for Deep Research

Please evaluate `surg` critically along the following architectural dimensions and propose high-leverage, evidence-backed upgrades (distinguishing **proven literature / engineering consensus** from **speculative bets**):

1. **Context Window Economics & Rotation Cadence:**
   - Is `evaluatePulse`'s startup-aware threshold (`85k` standard, `75k` Codex, `+65k` delta / `150k` hard cap for `>=45k` Turn-1 Claude) near-optimal under prompt caching (`94–97%` cache read hits at `0.05x–0.1x` input cost) vs. context-rot accuracy decay?
   - Does the 30s-throttled passive MCP red-zone footer reliably change LLM compliance without polluting tool responses, or should rotation enforcement also hook into native harness lifecycle hooks (`.claude-plugin` / `.codex-plugin` `PreToolUse` / `Stop` hooks)?
2. **Startup Context Floor Asymmetry (Claude `~56–77k` vs. Antigravity `~15–18k`):**
   - Given Claude Code's irreducible `~20.6k` built-in tool schema floor + deferred tool/skill indices, how should `surg` adapt Driver vs. Worker placement across providers? Should Claude be reserved for higher-leverage shorter-horizon bursts (`Build` / `Judge`) while Antigravity (`15k` startup) or Codex handles long exploratory Driver loops — or vice versa?
3. **State Capsule Fidelity vs. Re-Reading Overhead:**
   - Currently `capsule` captures git commits, recent ledger runs, active lessons, and manually passed `--decisions`/`--rejected`/`--risks`/`--anchors`/`--next` strings (~1–2k tokens). What failure modes emerge across repeated capsule chains (telephone-game drift, lost negative constraints, stale file anchors), and what minimal structural additions (e.g., AST/symbol anchor verification, structured invariant checklist, automatic git diff stat) prevent multi-hop degradation without inflating capsule size?
4. **Regex/Brace Symbol Outlines (`surg-mcp.mjs`) vs. Semantic Accuracy:**
   - `code_outline` and `read_slice` use zero-dependency regex + brace counting (899 LOC total). Where does this break down on real C++/TypeScript/Python codebases (macros, multiline signatures, templates, decorators), and is there a zero-bloat way to improve precision (e.g., optional LSP/ctags/tree-sitter sidecar fallback) without compromising the 0-dependency / `<10ms` guarantee?
5. **Safety Gate Coverage & Anti-Reward-Hacking Gaps:**
   - `FORBIDDEN_RULES` checks 4 regex classes (`test-skip`, `ts-suppress`, `sleep-hack`, `empty-catch`) plus SHA-256 oracle locks, `TEST_INFRA_RE`, and allowlist/index checks. What realistic worker reward-hacking vectors bypass these gates (e.g., weakening assertions in newly created tests, mocking out the unit under test, silent fallback returns, modifying environment/config outside repo, deleting edge-case checks in allowlisted production code), and which cheap deterministic checks close the biggest gaps without raising false positives?
6. **Single-File Monolith & Concurrency Edge Cases in `surg-bench.mjs` (4,803 LOC):**
   - Are there race conditions in `cmdBaseline`/`cmdAudit` (e.g., `git stash create` on repos with submodules/LFS/sparse-checkout, Windows case-insensitive path normalization, concurrent `worktree` builds sharing `baselines/` or appending to the same monthly JSONL shard, `untrackedSet.length > 500` partial hashing)?
   - Should `surg-bench.mjs` be modularized into `scripts/lib/*.mjs` while preserving zero external dependencies, or does single-file portability outweigh maintainability at ~4.8k LOC?
7. **Statistical Routing Under Small-$N$ Non-Stationary Workloads:**
   - `advise` uses unstratified Wilson 95% CI per worker arm (`n >= 10`, `LCB >= 80%`). Because tasks vary wildly in difficulty (`feature` vs `refactor` vs `test`) and provider models update frequently, is Wilson CI alone too slow/confounded? Would contextual bandits, Thompson sampling with safety floors, or task-kind-stratified shrinkage / paired replay gating work better for a solo/small-team developer doing ~20–50 tasks/month?
8. **Upstream Provider Drop Resilience (Codex `provider_error`):**
   - Codex `gpt-6.2-sol@high` had 3 upstream `provider_error` drops out of 9 builds (1 rescued via audit). Beyond the 25-turn soft cap and cross-family 2nd-strike retry, what architectural mechanisms (checkpointed partial-work salvage, automatic `audit` rescue before retry, prompt/payload size ceilings, timeout/heartbeat heuristics) maximize recovery of partial valid edits?
9. **Turn-to-Task Attribution & `sessions` Table Accuracy:**
   - `matchTurnToTaskRun` correlates harvested `llm_turns` to `/surg` `tasks` by timestamp windows / explicit `--run` tokens. How accurate is timestamp-window attribution under parallel `Probe` or `worktree` `Build` dispatches (`<=3` concurrent workers), and how should `runId` correlation be made deterministic across all 3 harnesses?
10. **Strong-Judge Asymmetry Cost/Benefit Calibration:**
    - When is a dedicated 1-turn cross-family `Judge` (`opus@high` / `astra@high`) empirically worth its token + latency cost vs. stronger deterministic verification (property tests, sanitizers, static analyzers, mutation checks on the diff)?

## 8. Post-Review Errata

This map was the main input to an external architecture audit, and the audit inherited its errors. Corrections against the code at `411a046`, and what changed afterwards, are tracked in [audit-v3.2-response.md](audit-v3.2-response.md). The key one: the "22 safety catches" were flagged files and lines from 3 runs that were all recorded `accepted`, and 3,925 of a later run's 3,926 "violations" came from `matchesAllowlist` not supporting `dir/**` globs.
