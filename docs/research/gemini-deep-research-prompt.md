# Gemini Deep Research Prompt — Frontier Intelligence + 20× Usage Leverage for Self-Improving Coding Agents

> **How to use:** Paste the prompt below directly into **Gemini App → Deep Research** (included in your Google AI Pro plan) or run it via the official Gemini Interactions API (`node skills/surg/scripts/deep-research.mjs`) using your `$10/mo` AI Studio credits. Save the resulting report back into `docs/research/gemini-deep-research-report.md` and run `surg-bench.mjs evolve` to cross-check new techniques against your telemetry.

---

## Prompt (Copy Everything Below This Line)

You are conducting a comprehensive, evidence-first technical Deep Research study for an engineering team building **`/surg`** — a continuously self-improving, multi-provider coding agent orchestration system running inside **T3 Code** across three concurrent subscription quota pools (**Google Antigravity / Gemini 4 Neon, Carbon, Hydrogen**, **Anthropic Claude Opus 5.5 / Sonnet 5.5 / Fable 5.2**, and **OpenAI Codex GPT-6.2 Astra / Sol / Luna**).

### Dual Objective
1. **State-of-the-Art Frontier Intelligence:** Match or exceed monolithic frontier-model solve rates on complex, multi-file, cross-language engineering tasks (e.g., C++20/Qt native plugins, TypeScript/Node, Python, systems debugging, concurrency, architecture).
2. **20× Effective Work per Allocated Usage Quota:** Multiply the amount of verified shipped engineering work per unit of frontier quota by **≥ 20×** compared to monolithic frontier sessions, strictly via legitimate architectural, context, routing, and caching engineering (no ToS/quota workarounds).

### Empirical Baseline Observed on Our System (10-Day Telemetry, 510.6M Tokens)
- Long-lived sessions suffer severe **quadratic input-token compounding**: our heaviest frontier threads averaged **205k–317k tokens/turn** (peaking at **511k**), burning **218–505 input tokens per 1 output token** despite **95%–98.7%** prompt cache hit rates.
- In a 5-module C++20/Qt batch (+8,091 LOC across 107 files), offloading implementation to a cheaper workhorse worker (`gpt-6.2-sol@high`) yielded **100% write-build quality** and **0 safety violations**, yet total frontier leverage was only **2.3×** because the Driver remained in a 313k-context thread for 139 turns (`43.66M` frontier tokens vs. `22.09M` across all 7 workers).
- Unstructured exploration and missing SDK header pre-checks triggered 3 read-only Step-0 stops (`1.37M` tokens), while long worker runs (>25–45 turns) occasionally hit upstream HTTP 400 drops.

### Required Research Tracks (Cite Papers, Benchmarks & Quantified Numbers)

1. **Multiplicative Context & Cache Engineering (Targeting 5×–10× Alone):**
   - Exact mathematical tradeoffs between **prompt-cache prefix stability** vs. **context compaction** vs. **clean-slate State Capsule thread handoffs** across Anthropic, OpenAI, and Gemini KV-cache pricing/TTL rules.
   - SOTA **Agent-Computer Interface (ACI)** compression techniques: Tree-sitter/PageRank repository maps (Aider, SWE-agent, Graphify), deterministic test-output truncation/structuring (e.g., RTK / failure-only extractors), and exact line-anchor brief design.
   - Optimal context-window reset thresholds (`C_max`) where starting a fresh thread with a distilled State Capsule beats continuing a warm cached thread.

2. **Multi-Tier Routing, Cascading & Effort-Budget Calibration (Targeting 3×–5×):**
   - Empirical comparisons of **Architect/Editor**, **Planner-Worker-Reviewer**, **RouteLLM**, **CascadeFlow**, and **Token-Budget-Aware Reasoning** on SWE-bench Verified, SWE-bench Pro, and LiveCodeBench.
   - Reasoning-effort scaling curves (`low` / `medium` / `high` / `xhigh` / `max`): which coding sub-tasks show flat quality curves from `medium → xhigh` (safe downshift) vs. steep gains (must keep `xhigh`)?
   - **Cross-model adversarial verification (Judge/Critic):** When does a 1-turn cross-family diff audit (e.g., Claude auditing Codex/Gemini output, or Gemini/Codex auditing Claude output) catch bugs missed by same-family self-review, and what is the optimal trigger threshold?

3. **Multi-Pool Subscription Quota Optimization (5-Hour Rolling + 7-Day Weekly Dual Caps):**
   - Best practices for balancing **5-hour rolling windows** and **7-day weekly caps** across heterogeneous provider subscriptions (Antigravity / Claude / Codex) without triggering mid-task lockouts.
   - How to define a fair, provider-agnostic **Frontier-Equivalent Unit (FEU)** and **Frontier Leverage Ratio (`Nx`)** metric that tracks real quota economics alongside raw token counts and API-equivalent USD.

4. **Continuously Improving, Execution-Grounded Agent Systems (Closed-Loop Learning Without Drift):**
   - Practical engineering designs combining **Contextual Bandits / Beta-Binomial Thompson Sampling** (online worker & effort selection with safety-floor constraints), **Agentic Context Engineering (ACE) / Dynamic Cheatsheet** (incremental delta playbooks with hard token caps to prevent *brevity bias* and *context collapse*), and **GEPA** (Pareto reflective prompt/skill evolution from execution traces).
   - How to prevent **self-modification drift**, **reward hacking**, **Heisenbench telemetry overhead**, and **playbook rot** over months of real production use across dozens of repositories.

5. **Concrete Recommendations & Failure-Mode Matrix:**
   - Produce a prioritized ranked roadmap of the top 10 highest-ROI mechanisms sorted by `(Measured Leverage Multiplier × Implementation Simplicity)`.
   - Include a failure-mode table mapping each optimization (e.g., aggressive downshifting, premature compaction, stale playbooks, cheap-worker retry loops) to its measurable telemetry alarm and automated circuit breaker.

### Output Format
- Executive summary with a quantified **20× Leverage Decomposition Table** (showing conservative, realistic, and stretch multipliers per lever).
- Deep-dive sections for Tracks 1–5 with citations (author/year/paper or benchmark).
- Concrete JSON/SQL schemas or pseudo-algorithms for the online router, State Capsule format, and bounded ACE playbook curator.
