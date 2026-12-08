# surg v3.2 Audit — Response Ledger

Source: *Surg v3.2 Architecture Audit — fact-checked* (external deep-research audit of `411a046`, fact-checked 2026-12-08).
Every finding is listed with the fact-check verdict and what was done about it.

**Status key:** ✅ fixed in this change · ➖ already handled or no change needed · ⏸ deferred, with the trigger that reopens it · ✗ rejected (claim was wrong)

## 1. Found while checking the audit against the code (not in the audit)

| # | Finding | Status | Change |
|---|---|---|---|
| F1 | `matchesAllowlist` supported only exact paths and `dir/` prefixes, so `third_party/Qt/6.8.3-probar/**` matched nothing. 3,925 of run `run_20261208090822`'s 3,926 "allowlist violations" were this bug, not build noise. | ✅ | `globToRe`: `*` (one segment), `**` (any depth), `?`. Syntax documented in `SKILL.md` §3. |
| F2 | Gates were advisory. `audit --record --outcome accepted` silently overrode a failing audit. 4 runs were accepted despite flags, including a read-only probe that edited 5 docs and tampered with an oracle. Two `step0_stop` builds (2 and 9 changed files) broke the zero-edit contract unflagged. | ✅ | `record` refuses `accepted` when gates fail unless `--override "<reason>"` is given. New `tasks` columns: `gate_status` (`pass` / `blocked` / `overridden`), `gate_failures`, `gate_override_reason`. A `step0_stop` with edits is recorded as `blocked` (`step0_edits:N`). |
| F3 | Gate metrics summed flagged files and lines ("22 catches"), and the report summed three counters together, counting the same run more than once. | ✅ | All gate metrics now count runs. New: `gateFlaggedRuns`, `acceptedDespiteFlags`, `gateOverrides`. On a copy of the live store: **6 runs flagged, 4 accepted despite flags, 0 with a recorded reason.** |
| F4 | A `provider_error` run with a green oracle counted as "rescued" even if its gates failed. | ✅ | Rescue requires `gate_status != 'blocked'`. |
| F5 | The live store was never priced: `rates.json` has empty `models`, so 0 of 6,949 turns had `estimated_cost_usd`. | ✅ | Built-in list prices (see §2, item 2). |

## 2. The fact-checker's five "do now" items

| # | Item | Status | Detail |
|---|---|---|---|
| 1 | Make gate catches meaningful: per-run blocked/overridden flag with reason; count runs, not lines; stop build output from adding noise | ✅ | F1–F4. The "noise" turned out to be the glob bug (F1), not build output. |
| 2 | Split API cost from quota weight; fix the cliff regex | ✅ | `estimated_cost_usd` is now the API-equivalent cost at Dec 2026 list prices (`cost_source = list_price`, or `rates_json` when overridden). `quota_feu` stays the subscription-burn weight and is documented as such. Existing column names were kept (renaming would break shards and views). The 272k cliff now covers `gpt-6[.x]-sol/astra/luna`, adding the missed `gpt-6.1-sol` and `gpt-6-luna`, and applies to USD as well as FEU. Haiku pays 5× above 100k. The Carbon wording now says 3.0 = ~4× Neon / ~8× Hydrogen. **Limit:** turns already in the store keep a null cost, because harvest skips turn IDs it has already seen. Only new turns are priced. |
| 3 | Run-ID header and attribution coverage | ✅ | The brief now opens with `<!-- surg:run=<runId> mode=… -->`. Harvest attributes a worker transcript to its run when the header appears before any model output and the turn falls inside the run's time window, which rejects stale headers quoted in a later handoff. Baseline: 433 of 6,949 turns linked to a run. Measure after the next `/surg` runs: `sql "SELECT role_in_run, COUNT(*) FROM llm_turns WHERE timestamp >= '2026-12-09' GROUP BY 1"`. |
| 4 | One-turn judges via `claude -p --bare`; trim the interactive Claude floor | ⏸ config | Judges are launched by T3 `delegate_task`, which gives surg no way to pass `--bare`. `--bare` only helps standalone `claude -p` dispatch, and bundled API credits apply only with a Console API key. Interactive floor: on 2026-12-08, 7 duplicate Claude skills, 13 duplicate universal skills and the dead `whatsapp` MCP server were removed. Remaining levers are per-skill choices: `disable-model-invocation: true`, `ENABLE_TOOL_SEARCH`, and Codex `skills.max_context_tokens` / `[[skills.config]] enabled = false`. |
| 5 | Three cheapest anti-hack rules | ✅ | `exit-in-test` (exit calls only in test files, so CLI entry points don't trip it), `test-env-branch` (`NODE_ENV === 'test'`, `PYTEST_CURRENT_TEST`, `VITEST`, `JEST_WORKER_ID` in non-test code), and `python-swallow` (`except …: pass/return`, including the two-line form). Also listed in `worker.md` Forbidden Moves. |

## 3. Every audit finding

### Telemetry, statistics, pricing
| Finding | Verdict | Status | Note |
|---|---|---|---|
| 202 distinct sessions | UNVERIFIED | ➖ resolved | 202 = sessions with at least one context-carrying turn. There are 248 raw session IDs; the other 46 are Codex sessions that log only zero-context records. The map now says so. |
| "22 violations intercepted" | WRONG | ✅ | F2/F3. The map's cohort table was corrected. |
| v1.1 vs v3.2 catches comparison | PARTLY | ➖ | Different gate sets; not used as evidence. |
| `surg-mcp.mjs` header says ~650 tokens | VERIFIED drift | ✅ | Now ~471. |
| Cohort quality lift is unpowered (Fisher p = 1.0) | VERIFIED | ➖ | No claim of lift is made. Use paired `replay` for protocol changes. |
| Wilson dead zone (16/16 is the first possible promotion) | VERIFIED | ⏸ | Wilson stays as the safety gate; the audit's own simulation gives it the highest pass rate. Reopen hierarchical Bayes / CUSUM, and a per-task-kind Beta posterior display, at ~100 write builds. |
| Driver tokens pinned by the Turn-1 floor | VERIFIED arithmetic | ⏸ config | See §2, item 4. |
| GPT-6 FEU underpricing (−9.5% / −25.1% / −40.1%) | PARTLY | ✅ | Handled by the list-price USD column. `quota_feu` deliberately models Codex subscription use, not API billing. |
| Carbon +200% "pricing error" | PARTLY | ✅ | It is a quota weight, not a price; now documented as such (§2, item 2). |
| Neon cache-read price "not printed" | WRONG | ✅ | $0.15/MTok, Google's published rate, is used. |
| Legacy rows for Opus 5, Sonnet 5 and Fable 5.1 | VERIFIED | ✅ | Added to `DEFAULT_API_RATES`. |
| Codex Fast 2.5× / Ultrafast 8× | PARTLY | ➖ | For GPT-6.2 the multipliers are 2× and 6×, which surg already states. |
| Weekly caps dominate 5-hour windows | PARTLY | ⏸ | `rate_limit_secondary_pct` is already harvested (162 turns). Reopen when a weekly cap actually blocks work. |
| Claude Max 72-hour reset; "$200 credits" on Max and Team | WRONG | ✗ | Stale or misread sources. |
| Antigravity 4× `--agent` penalty | UNVERIFIED | ✗ | Not in the cited threads. |

### Context economics and rotation
| Finding | Verdict | Status | Note |
|---|---|---|---|
| Context-rot literature (Chroma, NoLiMa, Laban, ContextRot) | VERIFIED (award unconfirmed) | ➖ | Supports the existing rotation design. |
| Cache write/read asymmetry; rotation break-even 29.4 / 47.1 turns on raw Claude | VERIFIED arithmetic | ⏸ | Informs HOLD_FINISH, below. |
| EOQ optima; 65k Antigravity Red cap | UNVERIFIED (assumed hazard curve) | ⏸ | Fit the hazard to surg's own telemetry (context per turn vs. later oracle failure and rework) before moving thresholds. |
| HOLD_FINISH / RED_STRUGGLE | speculative | ⏸ | Needs paired replay. |
| Haiku compaction trigger 90k → 80k | VERIFIED guidance | ⏸ | The right value is 100k minus the largest observed turn growth; set it from data. |
| Split `CACHE_TTL_EXPIRED` from prefix breaks | VERIFIED docs; Antigravity figures PARTLY | ⏸ | Reopen when CACHE_THRASH alarms coincide with long inter-turn gaps. |
| Role placement table (Neon driver, bare Opus judge) | model output | ⏸ | Not measured. The bare-mode judge keeping 56.8% F1 is an assumption (WRONG as stated). |
| Passive footer misses native-tool-only work | VERIFIED | ⏸ | Native hooks: Claude `PostToolBatch`/`Stop`/`PreCompact`, Codex `Stop`/`PreCompact`. Antigravity hooks only as an opt-in, never a fail-closed `PreToolUse`. Reopen if marathon sessions continue. |

### Capsules and code outline
| Finding | Verdict | Status | Note |
|---|---|---|---|
| capsule.v2 (invariants, git artifact trail, symbol anchors, typed REJECTED) | proposal | ⏸ | Reopen when a multi-hop capsule failure is observed. |
| Regex/brace outline breaks on C++/TS/Python edge cases | plausible, untested | ⏸ | Reopen (ctags sidecar plus lexical fallback) when a truncation bug is logged on Probar. The trace-mcp "24–165 ms" figures are tool counts (WRONG). |

### Safety gates and verification
| Finding | Verdict | Status | Note |
|---|---|---|---|
| Bypass 1: `exit(0)` in tests | VERIFIED gap | ✅ | `exit-in-test`. |
| Bypass 2: weakened or tautological assertions | VERIFIED gap | ⏸ | Assertion-delta check. Reopen on the first observed case. |
| Bypass 3: non-empty swallows, guard deletion | PARTLY | ✅ / ⏸ | Python `except/pass` ✅. JS `catch (e) { return null; }` and the guard-deletion warning ⏸. |
| Bypass 4: test-environment branches | VERIFIED gap | ✅ | `test-env-branch`. |
| Bypass 5: oracle that already passes before the fix (`--expect-fail`) | VERIFIED gap | ⏸ | `SKILL.md` already has a manual "confirm failure on BASE" step for test-first builds. Automate when a pre-passing oracle is caught. |
| Bypass 6: >500 untracked blind zone | WRONG premise | ⏸ | Allowlisted untracked files are always hashed. The real gap is non-allowlisted pre-existing untracked files beyond 500; reopen in a repo that exceeds the cap. |
| `step0_stop` validated by ImpossibleBench | PARTLY (model-dependent; weaker for Claude) | ➖ | Kept. F2 now flags `step0_stop` runs that edited files. |
| Retire `astra@high` as Judge | VERIFIED (Qodo) | ✅ | `sol@medium` over Claude/Gemini diffs; fresh `sol@medium` in single-pool Codex. Updated in `SKILL.md`, the user manual and the map. |
| Restrict the Judge to high-risk diffs | — | ➖ | `SKILL.md` already uses a narrow trigger. |
| ASan + diff-scoped clang-tidy for Probar | VERIFIED (cppcheck part WRONG) | ⏸ | Probar oracle configuration, not surg code. |
| Mutation-testing gate | speculative | ⏸ | Replication caveat on buggy code under test. |

### Reliability, attribution, monolith
| Finding | Verdict | Status | Note |
|---|---|---|---|
| CUSUM + hierarchical-EB router; Monte Carlo study | UNVERIFIED / internally contradictory | ⏸ / ✗ | See Wilson above. The simulation is not reproducible. |
| Paired replay with McNemar | VERIFIED principle | ➖ | `replay` exists. The "89 paired tasks" figure is unverified. |
| Codex 400 root causes | mostly VERIFIED (#4813, #44779 miscited) | ➖ | Supports the never-retry rule. |
| Automated salvage on worker drops | VERIFIED (1 of 3 rescued) | ✅ | `SKILL.md` escalation ladder: run `oracle` + `audit` before discarding, with three outcomes. No new code; both commands already exist. |
| Codex 16–18 turn cap; prefer worktrees | EOQ-derived | ⏸ | |
| Timestamp attribution "50–67% collisions" | WRONG mechanism (ambiguous turns are dropped, not misassigned) | ✅ | §2, item 3 fixes the coverage problem. |
| Empty `sessions` table | VERIFIED | ⏸ by design | The zero-overhead latch skips `session_start`; the report derives sessions from `llm_turns`. Reopen when Driver→Worker lineage roll-ups are needed. |
| `git gc` can prune the baseline stash commit | WRONG | ✗ | 2-week prune grace. Pinned refs are optional hygiene. |
| lint-staged "#13489" submodule bug | WRONG (#1348) | ✗ | An empty `git stash create` already falls back to HEAD. |
| LFS and sparse-checkout hazards | UNVERIFIED | ⏸ | |
| `core.ignorecase` false rejections | WRONG premise | ⏸ | Windows already folds case and slashes. Remaining gaps: folding follows the OS rather than `core.ignorecase` (macOS), and case-only renames get no warning. Reopen on macOS use. |
| runId collisions (6 random bytes) | PARTLY | ➖ | 3 bytes plus a timestamp is enough. |
| EBUSY/EPERM on shard appends | PARTLY | ⏸ | Reopen on the first observed lock error. |
| `node:sqlite` RC in Node 24.15+ | WRONG (v25.7.0) | ✗ | |
| WAL, `busy_timeout`, `BEGIN IMMEDIATE` | VERIFIED advice | ➖ / ⏸ | WAL is already on. `busy_timeout` waits for concurrent `maintain` runs. |
| Split `surg-bench.mjs` into modules | judgement | ⏸ | Reopen on test pain or a second maintainer. |
| Roadmap labels audit-modelled items "Proven Consensus" | PARTLY | ➖ | Noted. Those items are treated as speculative here. |
| Process note: the map drifted from the code | VERIFIED | ✅ | Map corrected (test sizes, `run_compact` 180 s, Carbon ratio, sessions definition, catches) with a §8 errata section. |

## 4. Verification

- `node --test skills/surg/scripts/surg-mcp.test.mjs skills/surg/scripts/surg-bench.test.mjs`: 20/20 pass (17 existing + 3 new in "v3.2 audit follow-ups").
- All 3 new tests fail against `411a046`'s `surg-bench.mjs`: glob not matched, no forbidden hits, worker not attributed.
- `report` on a scratch copy of the live store shows `flagged=6 [allowlist=5 | oracle_tamper=1 | forbidden=3] | accepted_despite_flags=4 (override=0)`. The live store was not modified.

## 5. Open decisions

- **Skill version:** gate enforcement changes acceptance semantics. Bump `skill_version` (e.g. 3.3.0) so cohorts before and after the change stay separable.
- **Backfill:** re-label the 4 historical accepted-despite-flags runs with `annotate`, or leave them as recorded.
