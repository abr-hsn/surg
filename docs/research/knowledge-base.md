# `/surg` v3.1 Knowledge Base — Frontier Intelligence & 20× Usage Leverage

*Synthesized from 2025–2026 agentic systems research, cross-family peer reviews, our Dec 2026 Gemini Deep Research study (`docs/research/gemini-deep-research-report.md`), and 10-day local telemetry (`2026-11-27` – `2026-12-06`, **510.61M tokens**, **3,210 turns** across Antigravity, Claude, and Codex).*

---

## 1. Empirical Ground Truth From Our Own Telemetry (Nov 27 – Dec 06, 2026)

### A. Where Tokens Actually Burn (Quadratic Context Compounding)
Across our 15 heaviest sessions, **context bloat—not raw output volume—dominates quota burn**:

| Session / Project | Harness / Model | Turns | Avg Ctx / Turn | Peak Ctx | Total Tokens | Output Tokens | Input:Output Ratio |
|---|---|---:|---:|---:|---:|---:|---:|
| ProBar Thread (pre-`/surg`, runs 1–48) | Antigravity / `gemini-4-neon` | 588 | 317.7k | 511.6k | 187.65M | 859.6k | **218 : 1** |
| ProBar Thread (during `/surg` v1.1, runs 49–57) | Antigravity / `gemini-4-neon` | 139 | 312.8k | 511.0k | 43.66M | 178.1k | **245 : 1** |
| ProBar Codex Long Session | Codex / `gpt-6.2-sol` | 214 | 221.3k | 312.1k | 47.44M | 94.0k | **505 : 1** |
| `24-AI DESIGN` Calendar 2027 (Dec 5) | Claude / `claude-opus-5-5` | 188 | 205.3k | — | 38.60M | 200.0k | **193 : 1** |
| `abn-chrome` (Dec 3) | Antigravity / `gemini-4-neon` | 138 | 178.1k | 376.8k | 24.77M | 188.0k | **132 : 1** |

**Key Law:** Even with **95%–98.7% prompt cache hit rates**, total tokens grow quadratically ($\mathcal{O}(N^2)$) inside long-lived threads. Running `/surg` v1.1 inside a 48-run thread kept Driver context at **313k/turn** for 139 turns (`43.66M` Neon tokens), reducing overall leverage on ProBar Batch 4 (+8,091 LOC, 107 files) to **2.3×** even though `gpt-6.2-sol@high` delivered **100% write-build quality** and **0 safety-gate violations** across `22.09M` worker tokens!

### B. Five Data-Integrity Bugs Discovered in `surg-bench` v1.1
1. **Missing `~/.codex/archived_sessions/`:** T3 Code archives completed Codex child threads there; v1.1 silently missed **18 sessions (351 turns, 29.59M tokens)**, including 5 of 7 ProBar Batch 4 workers (`14.35M` tokens).
2. **Codex Desktop 0-token mirror pollution:** Every 12 hours (`05:46Z` / `17:46Z`), Codex Desktop mirrors Claude sessions into `~/.codex/sessions/` (`originator: "Codex Desktop"`, empty `model: ""`) with synthetic `token_count` events (`input=0, output=0, total≈3k`), injecting phantom Codex rows (`Admin`, `Adult Chapters`, etc.).
3. **Antigravity `"Out"` project mis-tagging:** `inferProjectFromAgyToolCalls()` only matched `dev|projects|repos|work|scratch` prefixes (missing `D:\06-ABR\Probar`) and regex-scanned `JSON.stringify(tc.args)` *including* `write_file` `Content`, tagging 102 ProBar Driver turns as `project = "Out"` and breaking `matched_run_id` attribution.
4. **Misleading `1st-pass = 28.6%` KPI:** Dividing `accepted / all_dispatches` lumped clean read-only `step0_stop` spec-catches (which *saved* ~20m throwaway builds by catching Illustrator SDK header bugs) and rescued upstream `provider_error` runs (53/54 passing files) into worker failures.
5. **Conflated gate turns vs. telemetry overhead + unpriced quota weights:** Median `baseline`+`audit` runtime was `1.07s`, yet 10 standalone Driver turns in a 313k-ctx thread burned `1.92M` tokens calling `surg-bench.mjs` alone; `rates.json` had `models: {}`, leaving cost & Frontier Leverage (`Nx`) unmeasured.

---

## 2. Synthesized 2025–2026 Research & Cross-Family Peer Review (Opus 5.5 XHigh + GPT-6.2 Astra High)

Independent blind reviews of the initial v2.0 draft by **Claude Opus 5.5 (XHigh)** and **GPT-6.2 Astra (High)** converged on six critical engineering corrections that govern the final v2.0 architecture:

### Correction 1 — Additive Cost Accounting & Honest Primary Metrics (Anti-Goodhart)
- **Do not multiply overlapping levers across different denominators:** Context resets and Driver turn reduction both shrink Driver spend, while worker routing and effort calibration shrink Worker spend. True task cost is **additive**:
  $$\text{Total Task Cost} = \text{Driver} + \text{Worker} + \text{Judge/Review} + \text{Retries/Stops} + \text{Reintegration}$$
- **Drop gameable metrics:** Never optimize *"cost per 1k LOC"* (rewards code bloat) or *"Work Turns × Ref Ctx"* (rewards slow workers).
- **Honest Primary Metrics:**
  1. **Per-Pool Tokens per Accepted Task** (median, tracked separately for `antigravity`, `claude`, and `codex`, because the 3 subscriptions enforce separate 5h/weekly caps).
  2. **Direct Provider Quota Delta** (`rate_limits.primary.used_percent` / `secondary.used_percent` when Codex emits non-null values).
  3. **14-Day Rework Rate:** Fraction of accepted `/surg` runs whose changed files/lines require rework in later git commits within 14 days.
  4. **Wilson 95% Confidence Intervals** on Write-Build Quality, Dispatch-to-Green, and Step-0 Spec Catch rates — explicitly reporting `insufficient n (<10)` when evidence is sparse instead of overfitting to small samples.
  5. **Frozen Replay Set (`surg-bench.mjs replay`):** Paired A/B tasks from identical `BASE` commits and hash-locked oracles comparing inline vs. `/surg` across skill versions (eliminating cohort confounding).
  6. **FEU (Frontier-Equivalent Units):** Retained strictly as an optional, transparent **secondary proxy** (`rates.json`), never a substitute for per-pool consumption.

### Correction 2 — What We Kept vs. Cut for v2.0
- **KEPT (Proven High-Leverage Core):**
  1. **State Capsule (`surg-bench.mjs capsule`):** Highest-payoff lever backed directly by our 510M-token telemetry (`313k → ~45k` avg Driver context). Emits a ≤1.5k-token verified-boundary handoff (commits, run ledger, decisions, rejected alternatives, open risks, source anchors, active gotchas) and instructs the user to open a fresh thread (honoring T3's `t3_thread_launch` rule).
  2. **Clipped Oracle Runner (`surg-bench.mjs oracle --run <id>`):** Hash-verifies oracle files first, executes the oracle, saves raw output to a temp file, and returns ONLY exit code + elapsed ms + last 20 lines + log path — stopping 5,000-line test/build dumps from permanently poisoning Driver context.
  3. **Cross-Family Second-Strike Worker Escalation:** Instead of burning Frontier Driver quota inline immediately after 1 failed worker write attempt (on implementation errors, not spec flaws), retry once on a **different model family** worker with the failure trail before escalating inline.
  4. **Narrow Cross-Family Adversarial `Judge` Mode:** Triggered ONLY on consequential security, concurrency, schema/data migrations, public contracts, or invariants the oracle cannot mechanically test (never arbitrary LOC count). Receives diff + invariant + affected callers/tests; outputs only concrete `file:line` + failing input or `NO FINDINGS`.
  5. **Worker Hygiene & Step-0 Consumer Guard:** Name affected downstream consumers/exports in Step 0 and stop on unverified cross-boundary assumptions; cap worker turns at ~25 (preventing Codex 400 cliffs observed at 23–48 turns); redirect >30-line command output to temp files; keep green report ≤40 lines.
  6. **Execution-Grounded Repo Lessons (`surg-bench.mjs lesson` + `## surg gotchas`):** Keyed to distinct `run_id`s (preventing retry double-counting) + reproducible check, hard-capped at ≤10 active bullets per repo, with explicit retirement of contradicted lessons.
  7. **All 5 (+1 Backfill) Harvester & Reporting Fixes:** Scan `~/.codex/archived_sessions/`, filter Codex Desktop 0-token mirrors, fix Antigravity `"Out"` project inference via structured paths + canonical repo roots, separate safety-gate vs. telemetry overhead, add `harvest --backfill` for in-place re-attribution, and compute Wilson 95% CIs.
  8. **Budget-Capped `recon`, Wilson-Gated `advise`, & Weekly `evolve` Digest (Neon Override):** Keeping a strict ≤35-line single-call `recon` eliminates 4–8 sequential exploratory Driver turns (compounding quadratically in context); `advise` surfaces turn-level context/quota/reliability alarms immediately while strictly abstaining on effort downshifts until `n >= 10` write builds pass the 95% Wilson LCB ≥ 80% floor; `evolve` produces a human-reviewed weekly evolution digest combining `stats`, `rework`, `replay`, and `lessons` without silent drift.
- **CUT (Premature Complexity):**
  - Unconstrained 1,000-arm Thompson Sampling bandit (replaced by Wilson 95% CI–gated `advise`).
  - Unsupervised auto-mutation of `SKILL.md` (replaced by `evolve` proposals + frozen paired `replay` sets).

### Honest Leverage Expectation
- **Vs. Stale Long-Lived Thread (real-world habit observed in ProBar `6f0ae3c4`):** ~**15×–25×** reduction in Frontier Driver quota consumption (eliminating 313k-context quadratic drag + 139→~50 Driver turns + clipped oracle logs + worker offloading).
- **Vs. Clean Fresh Monolithic Frontier Thread:** ~**6×–12×** blended usage leverage (and **~15×–20×** pure Frontier-pool preservation) while maintaining or exceeding frontier quality via Step-0 consumer guards, hash-locked oracles, cross-family second-strike retries, and targeted cross-family adversarial `Judge` reviews.

---

## 3. Quota-Unit Proxy Model (FEU — Optional Secondary Metric, Updated v3.1)

Because T3 Code runs across **separate flat-rate subscription pools** (Antigravity / Claude / Codex) with independent 5-hour rolling + 7-day weekly caps, **per-pool tokens per accepted task** is always the primary metric. As an optional secondary proxy (`rates.json` `quota_weights`, editable), `surg-bench.mjs` v3.1 computes a **cliff-aware, provider-accurate FEU (Frontier-Equivalent Units)** normalized to **Claude Opus 5.5 (`$4/$20` = `1.00`)**:
- **Quota-weighted relative model weights (`DEFAULT_QUOTA_WEIGHTS`):**
  - `gemini-4-carbon`: **`3.00`** (`$4/$20` × ~3× Antigravity quota weight per Wokey third-party measurement — avoid as routine workhorse)
  - `claude-fable` (`$8/$40`, 50% Max weekly cap), `gpt-6.2-astra` / `gpt-6-astra` (`$8/$40`): **`2.00`**
  - `claude-opus` (`$4/$20`), `gpt-6.1-terra`: **`1.00`**
  - `gemini-4-neon` (`$3/$15`, 1× Antigravity weight): **`0.75`**
  - `claude-sonnet` (`$2/$10`), `gpt-6.2-sol` / `gpt-6.1-sol` / `gpt-6-sol` (`$2/$10`): **`0.50`**
  - `gemini-4-hydrogen` (`$1.50/$7.50`, 1× Antigravity weight): **`0.38`**
  - `claude-haiku` (`$0.10/$0.50`), `gpt-6-luna` / `gpt-5.6-luna` (`$0.10/$0.50`; note: no `gpt-6.2-luna` exists as of Dec 2026): **`0.025`**
- **Provider cache & long-context cliff multipliers applied in `computeQuotaFeuProxy()`:**
  - Cache read: `0.025×` (`claude-fable`), `0.10×` (`haiku`/`luna`), `0.05×` (Claude 5.5, GPT-6.2, Gemini 4).
  - Cache write: `1.00×` (Gemini 4 implicit caching and Codex subscriptions have zero write surcharge), `1.25×` (5m) / `2.00×` (1h) on Claude.
  - Long-context cliffs: **`>272k` input on GPT-6.2 Astra/Sol** multiplies input & cache by **`2.0×`** and output by **`1.5×`**; **`>100k` input on Claude Haiku** multiplies all tokens by **`5.0×`**.

---

## 4. Gemini Deep Research Synthesis (Dec 2026) — v3.1 Breakthroughs & Evidence Audit

Full report archived at [`docs/research/gemini-deep-research-report.md`](./gemini-deep-research-report.md). Below are the genuinely new, high-ROI breakthroughs verified against our v3.0 codebase and shipped in **v3.1**, with explicit provenance tags distinguishing peer-reviewed results, vendor system cards, third-party measurements, and modeled estimates.

### A. Six High-ROI Breakthroughs Shipped in `abstack` v3.1

1. **Dec 2026 Provider KV-Cache Mechanics & Pricing Cliffs** *(vendor pricing docs + Wokey measurement)*:
   - **Anthropic:** 5-minute TTL starts at **request start**, not response end — a 4m `xhigh` turn leaves ~60s for local builds before paying a **25× cold rebuild penalty** (`$1.00` vs `$0.04` on a 200k prefix). Main thread defaults to 1h TTL on subscriptions; subagents default to 5m. Changing `effort` mid-thread restarts the cache.
   - **OpenAI Codex:** Strict **`>272k` cliff** (`2×` input/cache, `1.5×` output across the entire request) on both GPT-6.2 Astra and Sol — our historical 313k-avg / 511k-peak sessions paid this cliff repeatedly. Conversely, Codex subscriptions carry **zero cache-write surcharge** (`1.0×`), making clean-slate resets even cheaper. Ban **Fast (`2×`)** and **Ultrafast (`6×`)** speed modes on background workers.
   - **Google Gemini 4:** Explicit caching removed (HTTP 400); zero-fee implicit caching requires a `4,096`-token floor, snaps back to recompute the trailing **`2,050` tokens** when turn delta `<2,050`, and wipes 100% of prefix on `thinking_level` changes. On Antigravity, **Gemini 4 Carbon carries ~3× effective quota weight** (Wokey measurement) — reserve Antigravity for 1×-weighted **Neon** and **Hydrogen**.

2. **EOQ Optimal Context Reset Threshold (`C_max*`) & HTTP 400 Root Causes** *(modeled EOQ + Hong et al., Chroma 2025 + Codex/Claude bug trackers)*:
   - Economic Order Quantity modeling across all 10 provider/TTL rules places the pure-cost optimum at **50k–85k tokens** (10–18 turns at 4.2k/turn), well below Chroma's Context Rot onset and OpenAI's 272k / Haiku's 100k cliffs.
   - Long-worker HTTP 400 drops (`>25–45` turns) trace to orphaned `tool_use`/`tool_result` pairs, malformed compacted tool payloads (`property_name_above_max_length` / `string_above_max_length`), and synchronous `context_length_exceeded`. **Fix:** tighten `session_pulse` to **`yellow >= 55k / 15 turns`**, **`red >= 85k / 25 turns`**, add `<70%` **KV-cache thrash** and **272k/100k cliff** alarms, and on persistent HTTP 400 never retry/compact — serialize git/log state into a fresh State Capsule thread.

3. **Effort Calibration & `low/medium → high` Escalation Cascade** *(Anthropic Opus 5.5 system card + Hex DataBench v1.1)*:
   - Opus 5.5 on Anthropic's SWE-bench Pro subset: `low` **87.4%** (`$0.11`), `medium` **92.8%** (`$0.21`, 1.0×), `high` **95.3%** (`$0.29`, 1.4×), `xhigh` **96.7%** (`$0.74`, **3.5×** for +1.4pp over `high`). On CursorBench 4.0, `high` → `xhigh` doubled tokens (`53k → 101k`) for **0.0pp** gain (`56.0% → 56.0%`).
   - Running **`low → high` cascade** (retrying only deterministic build/test failures at `high`) achieved **~97% at `$0.17/task`** — matching fixed `xhigh` at **4.35× lower cost**.
   - On Hex DataBench v1.1, **GPT-6 Sol at `max` regressed -4.3pp** vs `xhigh` at 1.69× cost (overthinking). **Rule:** default flat-curve slices to `medium` (or `low → high` cascade), ban `max` on routine builds, escalate the *model* rather than pushing mid-tier to `xhigh`/`max`, and never flip effort mid-thread.

4. **Strong-Judge Asymmetry & Selective Critic Policy** *(LiveCodeBench static-review experiment + arXiv:2610.01471v2 + Zylos / Cursor BugBot)*:
   - Prior-generation static review (116 LiveCodeBench problems) showed **strong → weak** judging (Opus 4.7 auditing Codex 5.5) raised pass rate **71.6% → 89.7%** (`p=.001`), whereas **weak → strong** (Codex 5.5 auditing Opus 4.7) caused a statistically significant **-8.6pp regression** (`91.4% → 82.8%`, `p=.046`).
   - Models regress to surface pattern matching above **500 LOC** diffs. **Rule:** enforce **Strong-Judge Asymmetry** (`opus@high` audits Codex/Gemini; `astra@high` audits Claude/Gemini; never weak-on-strong), chunk diffs `>500` LOC per module, restrict output strictly to Tier 1/2 defects (`file:line` + concrete failing input), and also trigger `Judge` when a worker needed `≥2` test-fix loops.

5. **Reversible Failure Diagnostics vs. Lossy CLI Proxies (RTK / Graphify Caution)** *(Lindenbauer et al., JetBrains NeurIPS 2025 arXiv:2508.21433; Condense / ServiceNow / repowise 2026 benchmarks)*:
   - Observation masking (`M = 10` turns) cut SWE-bench Verified cost **52.7%** while improving solve rate **+2.6% relative** (never mutate live prefix mid-thread — apply at capsule boundaries; keep active failing trace intact for thinking models).
   - Conversely, lossy external CLI wrappers like RTK **increased** total cost **+15.2%** and reduced solved tasks (`81.5% → 75.0%`) when filtering hid compiler/test failure lines; Graphify measured `0.546` recall / `0.033` precision on Django retrieval (`5.8%` Claude Code savings).
   - **Shipped in v3.1:** widened `surg-mcp` `run_compact` failure context to `i-1..i+3` (preserving multi-line C++/Qt compiler notes, TypeScript errors, and Python tracebacks) + always persist raw logs to temp disk pointers; added zero-token `--require "<paths>"` deterministic pre-flight check to `surg-bench.mjs baseline` to prevent 1.37M-token Step-0 stops.

6. **Environmental Reward-Hacking Hardening & Playbook Rot Defense** *(Reward Hacking Benchmark arXiv:2605.02964v1; EvilGenie arXiv:2511.21654; ACE Zhang et al., ICLR 2026 arXiv:2510.04618)*:
   - Simple environmental hardening cut test-tampering exploits **87.7% relative** (`6.5% → 0.8%`) with zero task-success loss (`82.8%` vs `83.2%`). **Shipped in v3.1:** expanded `FORBIDDEN_RULES` (`pytest.mark.skip/skipif`, `GTEST_SKIP`, `QSKIP`, `xit`/`xtest`/`xdescribe`, `test.fixme`, `t.Skip`, `#[ignore]`, `# noqa`, `# type: ignore`, `NOLINT`, `#pragma warning(disable`) and `TEST_INFRA_RE` (`.github/workflows/`, `CMakePresets.json`, `tsconfig.json`), plus a **2-repeat identical-error worker circuit breaker** in `worker.md`.
   - ACE proved monolithic rewrites trigger *context collapse* (`18,282 → 122` tokens, `-9.6pp`); append-only bounded bullets with staleness quarantine prevent rot. **Shipped in v3.1:** 45-day stale-lesson rot detector in `surg-bench.mjs evolve` & `advise`, plus Carbon-3× / 272k-cliff / `<70%` cache-thrash alarms.

### B. Modeled 20× Leverage Decomposition (Reference Model — Track Alongside Per-Pool Telemetry)

| Optimization Lever | Conservative | Realistic | Stretch | Status in `abstack` v3.1 |
|---|---:|---:|---:|---|
| 1A. Driver Isolation & State Capsule Resets (`C_max ≤ 55k–85k`) | 2.00× | 2.80× | 4.00× | **Shipped** (`session_pulse` 55k/85k + `capsule`) |
| 1B. ACI Compression, Reversible Failure Logs & Step-0 Pre-Flight | 1.30× | 1.55× | 1.90× | **Shipped** (`surg-mcp` + `baseline --require` + `oracle`) |
| 1C. KV-Cache Prefix Stability & TTL / Cliff Hygiene | 1.15× | 1.25× | 1.45× | **Shipped** (`session_pulse` `<70%` cache & cliff alarms) |
| 2A. Multi-Tier Architect/Worker Offload | 1.60× | 2.00× | 2.60× | **Shipped** (cross-pool `SKILL.md` routing + 3× Carbon guard) |
| 2B. Effort Calibration & `low/medium → high` Cascade | 1.25× | 1.45× | 1.75× | **Shipped** (`SKILL.md` v3.1 + Wilson `advise`) |
| 3A. Three-Pool Dual-Cap Quota Scheduling | 1.15× | 1.30× | 1.45× | **Partial** (`advise` 5h/7d + Carbon alarms; live meter CLI deferred) |
| 3B. Bandit Routing + Bounded ACE Playbooks | 1.10× | 1.20× | 1.35× | **Partial** (bounded `lesson` + 45d rot sweep; bandit deferred) |
| **Net Amdahl-Adjusted FEU Leverage (`0.85×` damping, modeled)** | **6.43×** | **20.86×** | **83.43×** | Verify empirically via `surg-bench.mjs stats` & `replay` |

### C. Explicitly Deferred to Phase 3 (Avoid Premature Complexity)
- **Safety-Constrained Thompson Bandit + ParetoBandit (`dual_lambda`):** Wait until telemetry reaches `n >= 30` accepted builds per `(lang, task_kind, risk_tier)` bucket; Wilson 95% CI–gated `advise` is safer and zero-drift at small `n`.
- **Automated Offline GEPA Rollouts (Agrawal et al., ICLR 2026):** Keep human-approved `evolve` digests + frozen `replay` sets; enforce the **Self-Harness Admission Gate** before promoting any future skill mutation (`Δpass_fail >= +5pp`, `Δpass_regression >= 0`, `ΔFEU <= +5%`, `exploit == 0%`).
- **Native Tree-sitter + PageRank Repo-Map:** Defer while zero-dep `surg-mcp` `code_outline` + `read_slice` delivers ~97% savings with `<10ms` startup and zero native build deps on Windows.


