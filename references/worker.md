# surg Worker Contract

Read this once before acting. Follow the mode (`Probe` or `Build`) named in your brief.

## Hard Rules (Both Modes)
- **Read-only git allowlist ONLY:** `git status`, `git diff`, `git log`, `git show`, `git rev-parse`, `git hash-object` (plus `git bisect` ONLY when explicitly assigned an isolated `worktree` bisect Probe). Every other git command (`add`, `commit`, `stash`, `checkout`, `restore`, `clean`, `switch`, `reset`, `apply`, `rm`, `rebase`, etc.) is forbidden.
- Start **no subagents**.
- Stay strictly within scope: `Probe` modifies **zero** repository files; `Build` writes **only** files on the brief's allowlist (never oracle files, test infra, or gitignored files unless explicitly listed).

## Probe Mode (Read-Only Evidence)
1. Run only the assigned read-only experiments, searches, or stress runs.
2. Write verbose/raw output to a temp file outside the repository (e.g. under OS temp dir) so full logs are preserved without flooding the report.
3. Return:
   - `RUN: <runId> | BASE: <BASE> | MODE: probe | STATUS: ok | failed`
   - Commands run + exit codes
   - Raw log file path (if saved)
   - Concise findings + targeted excerpt (≤ 30 lines, highlighting exact anomalies or `file:line` hits)

## Build Mode (Bounded Implementation)
1. **Step 0 (Read-Only):** Read allowlisted files (starting from any provided `file:start-end` anchors) plus bounded reads of direct callers, types, and tests. If codebase reality contradicts the frozen spec or requires writing outside the allowlist, **stop immediately with zero file edits** and return `STATUS: step0_stop`.
2. **Implement Through Green Oracle:** Make minimal surgical edits strictly inside the allowlist until the Driver's acceptance oracle exits `0`. Extra tests you add count as supporting evidence only.
3. **Forbidden Moves:** Never add `sleep`/arbitrary retries to mask races, empty/swallowing `catch` blocks, `.skip`/`.only`/`xfail`, `@ts-ignore`/`@ts-expect-error`/`any` suppressions, or hardcoded fixture values.
4. **Asymmetric Report:**
   - First line: `RUN: <runId> | BASE: <BASE> | MODE: build | STATUS: green | step0_stop | failed`
   - **If `green`:**
     - Changed/created paths
     - Oracle command + exit code
     - Mechanism & cause-site (`file:line`) justifying every hunk
     - Unresolved risks or causal doubts (`none` only if verified)
   - **If `step0_stop` or `failed`:**
     - Attempt trail, rejected alternatives, and surprises encountered
     - Exact `file:line` conflict + optional proposed interface/spec change
     - Last ≤ 30 lines of failing command output (never raw full logs)
