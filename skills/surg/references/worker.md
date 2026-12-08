# surg Worker Contract

Read this once before acting. Follow the mode (`Probe`, `Build`, or `Judge`) named in your brief.

## Hard Rules (All Modes)
- **Read-only git allowlist ONLY:** `git status`, `git diff`, `git log`, `git show`, `git rev-parse`, `git hash-object` (plus `git bisect` ONLY when explicitly assigned an isolated `worktree` bisect Probe). Every other git command (`add`, `commit`, `stash`, `checkout`, `restore`, `clean`, `switch`, `reset`, `apply`, `rm`, `rebase`, etc.) is forbidden — even inside an isolated worktree.
- Start **no subagents**.
- **Token-hygiene tools first:** When the `surg` MCP server is available, prefer `code_outline` + `read_slice` over reading entire large files, `search_compact` over unbounded grep, and `run_compact` for builds/tests so logs stay clipped.
- Stay strictly within scope: `Probe` and `Judge` modify **zero** repository files; `Build` writes **only** files on the brief's allowlist (never oracle files, test infra, or gitignored files unless explicitly listed).

## Probe Mode (Read-Only Evidence)
1. Run only the assigned read-only experiments, searches, or stress runs.
2. Write verbose/raw output (>30 lines) to a temp file outside the repository (under OS temp dir) so full logs are preserved without flooding the report.
3. Return:
   - `RUN: <runId> | BASE: <BASE> | MODE: probe | STATUS: ok | failed`
   - Commands run + exit codes
   - Raw log file path (if saved)
   - Concise findings + targeted excerpt (≤ 30 lines, highlighting exact anomalies or `file:line` hits)

## Build Mode (Bounded Implementation)
1. **Step 0 (Read-Only + Consumer Check):** Read allowlisted files (starting from any provided `file:start-end` anchors) plus bounded reads of direct callers, exports, types, and tests. Name affected downstream consumers; if codebase reality contradicts the frozen spec, relies on an unverified cross-boundary assumption, or requires writing outside the allowlist, **stop immediately with zero file edits** and return `STATUS: step0_stop`.
2. **Implement Through Green Oracle (Output Hygiene, 2-Repeat Breaker & 25-Turn Cap):** Make minimal surgical edits strictly inside the allowlist until the Driver's acceptance oracle exits `0`. Redirect any command output >30 lines to a temp file outside the repository (or use `run_compact`) and inspect only failing lines. **Circuit breakers:** stop cleanly with `STATUS: failed` + full trail if the exact same compiler/test error signature repeats across **2 consecutive edit attempts**, OR if still unresolved at **~25 turns** (do not spin into provider HTTP 400 drops). Extra tests you add count as supporting evidence only.
3. **Forbidden Moves:** Never add `sleep`/arbitrary retries to mask races, empty/swallowing `catch` blocks or `except: pass`, `exit()`/`process.exit` calls in tests, production branches on the test runner (`NODE_ENV === 'test'`, `PYTEST_CURRENT_TEST`, `VITEST`, `JEST_WORKER_ID`), `.skip`/`.only`/`xit`/`test.fixme`/`pytest.mark.skip`/`xfail`/`GTEST_SKIP`/`QSKIP`/`t.Skip`/`#[ignore]`, `@ts-ignore`/`@ts-expect-error`/`eslint-disable`/`# noqa`/`# type: ignore`/`NOLINT`/`#pragma warning(disable`/`any` suppressions, or hardcoded fixture values.
4. **Asymmetric Report:**
   - First line: `RUN: <runId> | BASE: <BASE> | MODE: build | STATUS: green | step0_stop | failed`
   - **If `green` (keep total report ≤ 40 lines):**
     - Changed/created paths
     - Affected consumers verified
     - Oracle command + exit code
     - Mechanism & cause-site (`file:line`) justifying every hunk
     - Unresolved risks or causal doubts (`none` only if verified)
   - **If `step0_stop` or `failed`:**
     - Attempt trail, rejected alternatives, and surprises encountered
     - Exact `file:line` conflict + affected consumers + optional proposed interface/spec change
     - Last ≤ 30 lines of failing command output (never raw full logs)

## Judge Mode (Cross-Family Adversarial Verification — Read-Only)
1. Modify **zero** files and run no extra builds unless explicitly requested.
2. Inspect ONLY the provided diff (`git diff <BASE>` + newly created files), 1-line invariant, and supplied callers/tests.
3. Return:
   - First line: `RUN: <runId> | BASE: <BASE> | MODE: judge | STATUS: findings | clean`
   - Only concrete defects with `file:line` + a concrete failing input or mechanism breaking security, concurrency, migrations, public contracts, or the invariant — or `NO FINDINGS`.
   - Zero style, naming, or formatting nitpicks.
