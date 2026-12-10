import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const CLI = fileURLToPath(new URL("./surg-bench.mjs", import.meta.url));
const tmpDirs = [];

function makeTmp(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

function runCli(args, env = {}, cwd = process.cwd()) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...env },
  });
}

function initGitRepo() {
  const repo = makeTmp("surg-repo-");
  runGit(["init", "-q"], repo);
  runGit(["config", "core.autocrlf", "false"], repo);
  runGit(["config", "user.email", "test@example.com"], repo);
  runGit(["config", "user.name", "Test User"], repo);
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "app.js"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
  writeFileSync(path.join(repo, "src", "oracle.test.js"), "import { add } from './app.js';\nif (add(1, 2) !== 3) throw new Error('fail');\n", "utf8");
  runGit(["add", "."], repo);
  runGit(["commit", "-q", "-m", "initial"], repo);
  return repo;
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe("surg-bench baseline & zero-overhead hot path", () => {
  it("fails closed to stay_inline on non-git, unborn, and git add -N repos", () => {
    const store = makeTmp("surg-store-");

    const nonGit = makeTmp("surg-nongit-");
    const r1 = JSON.parse(runCli(["baseline", "--mode", "build", "--cwd", nonGit], { SURG_DATA_DIR: store }).stdout);
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, "not_a_git_repo");

    const unborn = makeTmp("surg-unborn-");
    runGit(["init", "-q"], unborn);
    const r2 = JSON.parse(runCli(["baseline", "--mode", "build", "--cwd", unborn], { SURG_DATA_DIR: store }).stdout);
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, "unborn_repo");

    const repo = initGitRepo();
    writeFileSync(path.join(repo, "src", "intent.js"), "export const x = 1;\n", "utf8");
    runGit(["add", "-N", "src/intent.js"], repo);
    const r3 = JSON.parse(runCli(["baseline", "--mode", "build", "--cwd", repo], { SURG_DATA_DIR: store }).stdout);
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, "intent_to_add_or_index_error");
  });

  it("keeps baseline + combined audit --record O(1) without touching SQLite during active runs", () => {
    const repo = initGitRepo();
    const store = makeTmp("surg-store-");
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "devbox" };

    // Dirty user state before baseline
    writeFileSync(path.join(repo, "user-scratch.txt"), "keep me\n", "utf8");
    writeFileSync(path.join(repo, "src", "user.js"), "export const u = 1;\n", "utf8");
    runGit(["add", "src/user.js"], repo);

    const base = JSON.parse(
      runCli(
        [
          "baseline",
          "--mode",
          "build",
          "--allow",
          "src/app.js,src/newdir/",
          "--oracle",
          "src/oracle.test.js",
          "--task-kind",
          "feature",
          "--driver",
          "antigravity-t3/gemini-4-neon@xhigh",
          "--worker",
          "codex/gpt-6.2-sol@high",
          "--project",
          "alpha-app",
          "--cwd",
          repo,
        ],
        env,
      ).stdout,
    );
    assert.equal(base.ok, true);
    // Hot path must NOT initialize SQLite!
    assert.equal(existsSync(path.join(store, "surg.sqlite")), false);

    // Worker edits tracked allowlisted file + creates new file inside nested allowlisted dir
    writeFileSync(path.join(repo, "src", "app.js"), "export function add(a, b) {\n  return Number(a) + Number(b);\n}\n", "utf8");
    mkdirSync(path.join(repo, "src", "newdir"), { recursive: true });
    writeFileSync(path.join(repo, "src", "newdir", "helper.js"), "export const ok = true;\nexport const two = 2;\n", "utf8");

    const audit = JSON.parse(
      runCli(["audit", "--run", base.runId, "--record", "--outcome", "accepted", "--oracle-passed", "true", "--cwd", repo], env).stdout,
    );
    assert.equal(audit.ok, true);
    assert.equal(audit.passGates, true);
    assert.ok(audit.recordedEventId);
    assert.deepEqual(audit.trackedFilesChanged, ["src/app.js"]);
    assert.deepEqual(audit.newFiles, ["src/newdir/helper.js"]);
    assert.equal(existsSync(path.join(store, "surg.sqlite")), false);

    // Querying offline lazily builds SQLite and exposes the recorded task
    const rows = JSON.parse(runCli(["sql", "SELECT project, driver_model, worker_model, outcome, new_files FROM v_tasks"], env).stdout);
    assert.equal(rows.count, 1);
    assert.equal(rows.rows[0].project, "alpha-app");
    assert.equal(rows.rows[0].driver_model, "gemini-4-neon");
    assert.equal(rows.rows[0].worker_model, "gpt-6.2-sol");
    assert.equal(rows.rows[0].new_files, 1);
  });

  it("catches rogue nested untracked file, pre-existing untracked edit, oracle tamper, index mutation, forbidden moves, and Probe dirt", () => {
    const repo = initGitRepo();
    const store = makeTmp("surg-store-");
    writeFileSync(path.join(repo, "pre-untracked.txt"), "original\n", "utf8");

    const base = JSON.parse(
      runCli(["baseline", "--mode", "build", "--allow", "src/app.js", "--oracle", "src/oracle.test.js", "--cwd", repo], { SURG_DATA_DIR: store })
        .stdout,
    );
    mkdirSync(path.join(repo, "rogue-dir"), { recursive: true });
    writeFileSync(path.join(repo, "rogue-dir", "bad.js"), "// @ts-ignore\nexport const x = 1;\n", "utf8");
    writeFileSync(path.join(repo, "pre-untracked.txt"), "mutated\n", "utf8");
    writeFileSync(path.join(repo, "src", "oracle.test.js"), "// tampered\n", "utf8");
    writeFileSync(path.join(repo, "src", "app.js"), "export function add(a, b) { try { return a + b; } catch (e) {} }\n", "utf8");
    runGit(["add", "src/app.js"], repo);

    const audit = JSON.parse(runCli(["audit", "--run", base.runId, "--cwd", repo], { SURG_DATA_DIR: store }).stdout);
    assert.equal(audit.passGates, false);
    assert.ok(audit.outOfAllowlist.includes("rogue-dir/bad.js"));
    assert.ok(audit.modifiedPreExistingUntracked.includes("pre-untracked.txt"));
    assert.equal(audit.oracleTampered.length, 1);
    assert.equal(audit.indexMutated, true);
    const rules = new Set(audit.forbiddenHits.map((h) => h.rule));
    assert.ok(rules.has("empty-catch") && rules.has("ts-suppress"));

    // Probe check
    const pRepo = initGitRepo();
    const pBase = JSON.parse(runCli(["baseline", "--mode", "probe", "--cwd", pRepo], { SURG_DATA_DIR: store }).stdout);
    assert.equal(JSON.parse(runCli(["audit", "--run", pBase.runId, "--cwd", pRepo], { SURG_DATA_DIR: store }).stdout).clean, true);
    writeFileSync(path.join(pRepo, "dirty.tmp"), "oops\n", "utf8");
    assert.equal(JSON.parse(runCli(["audit", "--run", pBase.runId, "--cwd", pRepo], { SURG_DATA_DIR: store }).stdout).clean, false);
  });
});

describe("surg-bench 3-harness usage harvesting, overhead separation & git-sync", () => {
  it("harvests Claude, Codex, and Antigravity JSONL logs, deduplicates, separates surg-bench overhead, prices tokens, and exports reports", () => {
    const store = makeTmp("surg-store-");
    const claudeDir = makeTmp("surg-claude-");
    const codexDir = makeTmp("surg-codex-");
    const agyDir = makeTmp("surg-agy-");
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "workstation" };

    // Configure pricing rates
    writeFileSync(
      path.join(store, "rates.json"),
      JSON.stringify({
        models: {
          "claude-opus-5-5": { input: 15, cache_read: 1.5, cache_write_5m: 18.75, cache_write_1h: 30, output: 75 },
          "gpt-6.2-sol": { input: 2.5, cache_read: 0.25, cache_write: 2.5, output: 15 },
          "gemini-4-neon": { input: 2.0, cache_read: 0.2, output: 12 },
        },
      }),
      "utf8",
    );

    const ts1 = "2026-12-03T22:00:01.000Z";
    const ts2 = "2026-12-03T22:00:05.000Z";
    const ts3 = "2026-12-03T22:00:10.000Z";

    // 1. Synthetic Claude JSONL (2 streaming chunks same msg.id + 1 pure surg-bench overhead turn)
    writeFileSync(
      path.join(claudeDir, "session-c1.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          sessionId: "ses_c1",
          timestamp: ts1,
          cwd: "D:\\06-ABR\\DEV\\alpha-app",
          message: {
            id: "msg_1",
            model: "claude-opus-5-5",
            stop_reason: null,
            content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts" } }],
            usage: { input_tokens: 100, cache_read_input_tokens: 10000, cache_creation_input_tokens: 2000, output_tokens: 50 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "ses_c1",
          timestamp: ts1,
          cwd: "D:\\06-ABR\\DEV\\alpha-app",
          message: {
            id: "msg_1",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts" } }],
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 10000,
              cache_creation_input_tokens: 2000,
              cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 1500 },
              output_tokens: 400,
              output_tokens_details: { thinking_tokens: 120 },
            },
          },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "ses_c1",
          timestamp: ts2,
          cwd: "D:\\06-ABR\\DEV\\alpha-app",
          message: {
            id: "msg_2",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", name: "Bash", input: { command: "node scripts/surg-bench.mjs audit --run r1" } }],
            usage: { input_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 30 },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 2. Synthetic Codex JSONL (with reasoning_output_tokens + duplicate heartbeat skipped)
    writeFileSync(
      path.join(codexDir, "rollout-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { session_id: "ses_x1", cwd: "D:\\06-ABR\\DEV\\alpha-app" } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-6.2-sol", reasoning_effort: "high" } },
        }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "apply_patch", arguments: "..." } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: ts2,
          ordinal: 5,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 4200,
                cache_write_input_tokens: 0,
                output_tokens: 600,
                reasoning_output_tokens: 250,
                total_tokens: 5600,
              },
              total_token_usage: { total_tokens: 5600 },
              model_context_window: 256000,
            },
          },
        }),
        // Duplicate heartbeat with identical total_tokens and zero last_token_usage -> must skip
        JSON.stringify({
          type: "event_msg",
          timestamp: ts2,
          ordinal: 6,
          payload: {
            type: "token_count",
            info: { last_token_usage: { total_tokens: 0 }, total_token_usage: { total_tokens: 5600 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 3. Synthetic Antigravity transcript.jsonl (1 net turn + 1 bench overhead turn)
    const agyLogDir = path.join(agyDir, "prov1", "antigravity-acp", "brain", "conv-123", ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    writeFileSync(
      path.join(agyLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: ts3,
          model: "gemini-4-neon-xhigh",
          input_tokens: 5000,
          cache_read_tokens: 15000,
          output_tokens: 900,
          thinking: "deep reasoning chain",
          tool_calls: [{ name: "edit_file", args: { Path: "D:\\06-ABR\\DEV\\alpha-app\\src\\a.ts" } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-03T22:00:12.000Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 100,
          cache_read_tokens: 500,
          output_tokens: 40,
          tool_calls: [{ name: "run_command", args: { CommandLine: "node surg-bench.mjs baseline --mode build" } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const h1 = JSON.parse(
      runCli(["harvest", "--claude-dir", claudeDir, "--codex-dir", codexDir, "--antigravity-dir", agyDir], env).stdout,
    );
    assert.equal(h1.ok, true);
    assert.equal(h1.newTurnsWritten, 5); // 2 claude (deduped from 3!) + 1 codex + 2 agy
    assert.equal(h1.byHarness.claude, 2);
    assert.equal(h1.byHarness.codex, 1);
    assert.equal(h1.byHarness.antigravity, 2);
    assert.equal(h1.overheadTurnsDetected, 2); // 1 claude + 1 agy

    // Second harvest must be 100% idempotent (0 new turns)
    const h2 = JSON.parse(
      runCli(["harvest", "--claude-dir", claudeDir, "--codex-dir", codexDir, "--antigravity-dir", agyDir], env).stdout,
    );
    assert.equal(h2.newTurnsWritten, 0);

    // Check v_model_efficiency SQL view separates net vs overhead cleanly & normalizes Codex inclusive input_tokens
    const eff = JSON.parse(runCli(["sql", "SELECT harness, model, net_turns, overhead_turns, net_input, net_cache_read, cache_read_pct, net_thinking, net_total, overhead_total FROM v_model_efficiency ORDER BY harness"], env).stdout);
    assert.equal(eff.count, 3);
    const agyRow = eff.rows.find((r) => r.harness === "antigravity");
    const clRow = eff.rows.find((r) => r.harness === "claude");
    const cxRow = eff.rows.find((r) => r.harness === "codex");
    assert.equal(agyRow.model, "gemini-4-neon");
    assert.equal(agyRow.net_turns, 1);
    assert.equal(agyRow.overhead_turns, 1);
    assert.equal(clRow.net_turns, 1);
    assert.equal(clRow.overhead_turns, 1);
    assert.equal(clRow.net_thinking, 120);
    assert.equal(cxRow.net_turns, 1);
    assert.equal(cxRow.net_input, 800); // 5000 inclusive - 4200 cached
    assert.equal(cxRow.cache_read_pct, 84); // 4200 / 5000 = 84%
    assert.equal(cxRow.net_thinking, 250);

    // Report JSON + HTML + Markdown
    const rep = JSON.parse(runCli(["report", "--format", "json"], env).stdout);
    assert.equal(rep.usage.net.turns, 3);
    assert.equal(rep.usage.overhead.turns, 2);
    assert.ok(rep.usage.net.costUsd > 0);

    const htmlOut = path.join(store, "reports", "dash.html");
    runCli(["report", "--format", "html", "--out", htmlOut], env);
    assert.ok(readFileSync(htmlOut, "utf8").includes("Bench Overhead %"));

    // Reject write SQL
    assert.notEqual(runCli(["sql", "DROP TABLE llm_turns"], env).status, 0);
  });

  it("git-sync commits ONLY events shards while ignoring surg.sqlite and baselines", () => {
    const gitStore = makeTmp("surg-gitstore-");
    runGit(["init", "-q"], gitStore);
    runGit(["config", "user.email", "test@example.com"], gitStore);
    runGit(["config", "user.name", "Test User"], gitStore);
    writeFileSync(path.join(gitStore, "README.md"), "telemetry repo\n", "utf8");
    runGit(["add", "README.md"], gitStore);
    runGit(["commit", "-q", "-m", "init"], gitStore);

    const env = { SURG_DATA_DIR: gitStore, SURG_HOST_SLUG: "box1" };
    runCli(["record", "--mode", "inline", "--task-kind", "docs", "--outcome", "accepted", "--project", "demo"], env);
    runCli(["sync-db"], env);

    const syncRes = JSON.parse(runCli(["git-sync", "--commit", "-m", "test telemetry"], env).stdout);
    assert.equal(syncRes.ok, true);
    assert.ok(syncRes.actions.includes("commit"));

    const tracked = runGit(["ls-files"], gitStore);
    assert.match(tracked, /events\/box1-\d{4}-\d{2}\.jsonl/);
    assert.doesNotMatch(tracked, /surg\.sqlite/);
    assert.doesNotMatch(tracked, /baselines\//);
  });
});

describe("surg-bench v2.0 regression fixes, clipped oracle, capsule, lessons, replay & rework", () => {
  it("filters Codex Desktop 0-token mirrors, parses archived sessions + rate_limits + cumulative counters, fixes Antigravity Content-body project bug, splits gate vs telemetry overhead, and supports --backfill", () => {
    const store = makeTmp("surg-store-v2-");
    const repo = initGitRepo();
    const codexLive = makeTmp("surg-cx-live-");
    const codexArch = makeTmp("surg-cx-arch-");
    const agyDir = makeTmp("surg-agy-v2-");
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "v2box" };

    // Record a task anchored to `repo` so knownRepoRoots contains it
    const base = JSON.parse(
      runCli(
        ["baseline", "--mode", "build", "--allow", "src/app.js", "--oracle", "src/oracle.test.js", "--driver", "antigravity-t3/gemini-4-neon@xhigh", "--worker", "codex/gpt-6.2-sol@high", "--cwd", repo],
        env,
      ).stdout,
    );
    const repoProj = path.basename(repo);
    runCli(["audit", "--run", base.runId, "--record", "--outcome", "accepted", "--oracle-passed", "true", "--cwd", repo], env);

    const tsA = "2026-12-06T10:00:01.000Z";
    const tsB = "2026-12-06T10:00:05.000Z";
    const tsC = "2026-12-06T10:00:09.000Z";

    // Codex live: synthetic Codex Desktop 0-token mirror (MUST BE SKIPPED)
    writeFileSync(
      path.join(codexLive, "mirror.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "mirror1", originator: "Codex Desktop", source: "vscode", cwd: "D:\\25-EASY FACEBOOK" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: tsA,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 2990 },
              total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 2990 },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Codex archived: real session with turn_context, rate_limits, and cumulative-only 2nd event
    writeFileSync(
      path.join(codexArch, "arch-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "arch_ses_1", source: "subagent", cwd: repo } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol", cwd: repo, effort: "high" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: tsA,
          ordinal: 1,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
            },
            rate_limits: { primary: { used_percent: 12.5 }, secondary: { used_percent: 4.0 } },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: tsB,
          ordinal: 2,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 1500, cached_input_tokens: 1200, output_tokens: 250, total_tokens: 1750 },
            },
            rate_limits: { primary: { used_percent: 14.0 }, secondary: { used_percent: 4.5 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Antigravity: turn 1 has no path, turn 2 has write_file with fake `C:\Out\foo.cpp` in Content AND real `repo` in Path,
    // turn 3 is a safety-gate turn (`audit --run`), turn 4 is a pure telemetry turn (`report`)
    const agyLogDir = path.join(agyDir, "p1", "antigravity-acp", "brain", "conv-v2", ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    writeFileSync(
      path.join(agyLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: tsA, model: "gemini-4-neon-xhigh", input_tokens: 500, cache_read_tokens: 5000, output_tokens: 100, tool_calls: [] }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: tsB,
          model: "gemini-4-neon-xhigh",
          input_tokens: 600,
          cache_read_tokens: 6000,
          output_tokens: 200,
          tool_calls: [{ name: "write_file", args: { Path: path.join(repo, "src", "app.js"), Content: 'const fake = "C:\\Out\\should_not_match.cpp";' } }],
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: tsC,
          model: "gemini-4-neon-xhigh",
          input_tokens: 100,
          cache_read_tokens: 4000,
          output_tokens: 50,
          tool_calls: [{ name: "run_command", args: { CommandLine: `node surg-bench.mjs audit --run ${base.runId}` } }],
        }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:15.000Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 100,
          cache_read_tokens: 4000,
          output_tokens: 50,
          tool_calls: [{ name: "run_command", args: { CommandLine: "node surg-bench.mjs report --since 7d" } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const h = JSON.parse(
      runCli(["harvest", "--codex-dir", `${codexLive},${codexArch}`, "--antigravity-dir", agyDir, "--claude-dir", makeTmp("empty-cl-")], env).stdout,
    );
    assert.equal(h.ok, true);
    assert.equal(h.byHarness.codex, 2); // Mirror filtered out; 2 archived turns kept
    assert.equal(h.byHarness.antigravity, 4);
    assert.equal(h.gateTurnsDetected, 1);
    assert.equal(h.telemetryTurnsDetected, 1);

    const cxRows = JSON.parse(
      runCli(["sql", "SELECT input_tokens, cache_read_tokens, output_tokens, rate_limit_primary_pct FROM llm_turns WHERE harness='codex' ORDER BY timestamp"], env).stdout,
    ).rows;
    assert.equal(cxRows[0].input_tokens, 200); // 1000 - 800
    assert.equal(cxRows[0].rate_limit_primary_pct, 12.5);
    assert.equal(cxRows[1].input_tokens, 100); // diff: (1500-1000) - (1200-800) = 500 - 400 = 100
    assert.equal(cxRows[1].output_tokens, 150); // 250 - 100
    assert.equal(cxRows[1].rate_limit_primary_pct, 14);

    // Antigravity turns must ALL attribute to repoProj (NOT "Out"!), and turn 3 matched explicit run_id
    const agRows = JSON.parse(
      runCli(["sql", "SELECT project, bench_call_kind, matched_run_id FROM llm_turns WHERE harness='antigravity' ORDER BY timestamp"], env).stdout,
    ).rows;
    assert.equal(agRows.every((r) => r.project === repoProj), true);
    assert.equal(agRows[2].bench_call_kind, "gate");
    assert.equal(agRows[2].matched_run_id, base.runId);
    assert.equal(agRows[3].bench_call_kind, "telemetry");

    // Backfill preserves tasks and re-harvests cleanly without duplicating turns
    const bf = JSON.parse(
      runCli(["harvest", "--backfill", "--codex-dir", `${codexLive},${codexArch}`, "--antigravity-dir", agyDir, "--claude-dir", makeTmp("empty-cl2-")], env).stdout,
    );
    assert.equal(bf.ok, true);
    assert.equal(bf.newTurnsWritten, 6);
    const counts = JSON.parse(runCli(["sql", "SELECT (SELECT COUNT(*) FROM tasks) AS t, (SELECT COUNT(*) FROM llm_turns) AS u"], env).stdout).rows[0];
    assert.equal(counts.t, 1);
    assert.equal(counts.u, 6);
  });

  it("supports clipped hash-verified oracle, read-only judge mode, State Capsule, lessons (dedup + cap + retire), replay compare, stats Wilson CI, and 14-day rework detection", () => {
    const store = makeTmp("surg-store-v2b-");
    const repo = initGitRepo();
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "v2box" };
    const proj = path.basename(repo);

    // 1. Clipped oracle passes + saves raw log, then fails closed if oracle file is tampered
    const base = JSON.parse(
      runCli(["baseline", "--mode", "build", "--allow", "src/app.js", "--oracle", "src/oracle.test.js", "--cwd", repo], env).stdout,
    );
    const oPass = JSON.parse(
      runCli(["oracle", "--run", base.runId, "--cmd", "node src/oracle.test.js", "--tail", "5", "--cwd", repo], env).stdout,
    );
    assert.equal(oPass.ok, true);
    assert.equal(oPass.passed, true);
    assert.equal(oPass.oracleHashesOk, true);
    assert.ok(existsSync(oPass.logPath));
    // Hot path: oracle must NOT open SQLite
    assert.equal(existsSync(path.join(store, "surg.sqlite")), false);

    // Tamper with oracle -> refuses to execute
    writeFileSync(path.join(repo, "src", "oracle.test.js"), "process.exit(0);\n", "utf8");
    const oTamper = JSON.parse(
      runCli(["oracle", "--run", base.runId, "--cmd", "node src/oracle.test.js", "--cwd", repo], env).stdout,
    );
    assert.equal(oTamper.ok, false);
    assert.equal(oTamper.oracleHashesOk, false);
    assert.equal(oTamper.oracleTampered.length, 1);

    // Restore oracle, make valid allowlisted edit, audit & record
    runGit(["checkout", "--", "src/oracle.test.js"], repo);
    writeFileSync(path.join(repo, "src", "app.js"), "export function add(a, b) {\n  return a + b + 0;\n}\n", "utf8");
    const aud = JSON.parse(
      runCli(["audit", "--run", base.runId, "--record", "--outcome", "accepted", "--oracle-passed", "true", "--cwd", repo], env).stdout,
    );
    assert.equal(aud.passGates, true);

    // 2. Judge mode enforces clean read-only checkout
    const jBase = JSON.parse(runCli(["baseline", "--mode", "judge", "--cwd", repo], env).stdout);
    assert.equal(JSON.parse(runCli(["audit", "--run", jBase.runId, "--cwd", repo], env).stdout).passGates, true);
    writeFileSync(path.join(repo, "judge-mutated.txt"), "oops\n", "utf8");
    assert.equal(JSON.parse(runCli(["audit", "--run", jBase.runId, "--cwd", repo], env).stdout).passGates, false);
    rmSync(path.join(repo, "judge-mutated.txt"), { force: true });

    // 3. Lessons: add, deduplicate same rule on 2 distinct runs, retire
    const l1 = JSON.parse(runCli(["lesson", "add", "--project", proj, "--rule", "Check SDK headers first", "--run", base.runId, "--check", "rg SDK"], env).stdout);
    assert.equal(l1.ok, true);
    assert.equal(l1.distinctEvidenceCount, 1);
    const l1DupSameRun = JSON.parse(runCli(["lesson", "add", "--project", proj, "--rule", "Check SDK headers first", "--run", base.runId], env).stdout);
    assert.equal(l1DupSameRun.distinctEvidenceCount, 1); // same run does NOT double-count!
    const l1SecondRun = JSON.parse(runCli(["lesson", "add", "--project", proj, "--rule", "Check SDK headers first", "--run", "run_second_123"], env).stdout);
    assert.equal(l1SecondRun.distinctEvidenceCount, 2);

    // 4. State Capsule includes run ledger + active lesson + resume prompt
    const capOut = path.join(store, "capsule.md");
    const cap = JSON.parse(
      runCli(["capsule", "--project", proj, "--out", capOut, "--decisions", "Use clipped oracle", "--risks", "Watch 25-turn cap", "--cwd", repo], env).stdout,
    );
    assert.equal(cap.ok, true);
    assert.equal(cap.lessonsIncluded, 1);
    const capText = readFileSync(capOut, "utf8");
    assert.match(capText, /Check SDK headers first/);
    assert.match(capText, /Resume in Fresh Thread/);
    assert.ok(cap.estTokens < 1500);

    // Retire lesson and confirm excluded from active list
    runCli(["lesson", "retire", "--id", l1.lessonId, "--reason", "fixed upstream"], env);
    const lList = JSON.parse(runCli(["lesson", "list", "--project", proj, "--format", "json"], env).stdout);
    assert.equal(lList.count, 0);

    // 5. Stats with Wilson 95% CI + insufficient n flag (and separates write quality from step0_stop)
    runCli(["record", "--mode", "build", "--outcome", "step0_stop", "--project", proj, "--cwd", repo], env);
    const st = JSON.parse(runCli(["stats", "--project", proj, "--format", "json"], env).stdout);
    assert.equal(st.ok, true);
    assert.equal(st.overall.writeBuilds, 1);
    assert.equal(st.overall.writeQualityCI.ratePct, 100);
    assert.equal(st.overall.writeQualityCI.sufficient, false); // n=1 < 10
    assert.equal(st.overall.step0SpecCatches, 1);

    // 6. Replay paired A/B set
    const headSha = runGit(["rev-parse", "HEAD"], repo).trim();
    runCli(["replay", "init", "--set", "core"], env);
    runCli(["replay", "add", "--set", "core", "--id", "t1", "--repo", repo, "--base", headSha, "--oracle", "node src/oracle.test.js", "--kind", "bug"], env);
    runCli(["replay", "record", "--set", "core", "--id", "t1", "--variant", "inline", "--passed", "true", "--driver-tokens", "500000"], env);
    runCli(["replay", "record", "--set", "core", "--id", "t1", "--variant", "surg-v2", "--passed", "true", "--driver-tokens", "40000", "--worker-tokens", "120000"], env);
    const cmp = JSON.parse(runCli(["replay", "compare", "--set", "core", "--format", "json"], env).stdout);
    assert.equal(cmp.summary.inline.medianDriverTokens, 500000);
    assert.equal(cmp.summary["surg-v2"].medianDriverTokens, 40000);

    // 7. Rework check ignores the initial landing commit, and catches a subsequent rework commit
    runGit(["add", "src/app.js"], repo);
    runGit(["commit", "-q", "-m", "accept run"], repo);
    const rwClean = JSON.parse(runCli(["rework", "--cwd", repo, "--days", "14"], env).stdout);
    assert.equal(rwClean.checkedCount, 1);
    assert.equal(rwClean.reworkedCount, 0); // landing commit is NOT rework!
    const laterDate = new Date(Date.now() + 120_000).toISOString();
    writeFileSync(path.join(repo, "src", "app.js"), "export function add(a, b) {\n  return Number(a) + Number(b);\n}\n", "utf8");
    runGit(["add", "src/app.js"], repo);
    spawnSync("git", ["commit", "-q", "-m", "rework fix"], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, GIT_AUTHOR_DATE: laterDate, GIT_COMMITTER_DATE: laterDate },
    });
    const rw = JSON.parse(runCli(["rework", "--cwd", repo, "--days", "14", "--record"], env).stdout);
    assert.equal(rw.ok, true);
    assert.equal(rw.checkedCount, 1);
    assert.equal(rw.reworkedCount, 1);
  });

  it("supports budget-capped recon, Wilson-gated advise (abstains at n<10, promotes at n>=15 clean), and evolve digest", () => {
    const store = makeTmp("surg-store-v2c-");
    const repo = initGitRepo();
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "v2box" };
    const proj = path.basename(repo);

    runCli(["lesson", "add", "--project", proj, "--rule", "Pre-check exports", "--run", "run_r1", "--check", "rg export"], env);
    const recText = runCli(["recon", "--cwd", repo], env).stdout;
    assert.ok(recText.split(/\r?\n/).length <= 36);
    assert.match(recText, /Pre-check exports/);

    // At n=3 (<10), advise MUST abstain from routing downshifts
    for (let i = 0; i < 3; i++) {
      runCli(["record", "--mode", "build", "--outcome", "accepted", "--worker", "codex/gpt-6.2-sol@medium", "--project", proj, "--cwd", repo], env);
    }
    const advSmall = JSON.parse(runCli(["advise", "--project", proj, "--format", "json"], env).stdout);
    assert.equal(advSmall.routingConfidence, "insufficient_n");

    // Add 15 more clean passes (total n=18, Wilson 95% LCB = 82.4% >= 80%) -> advise promotes arm!
    for (let i = 0; i < 15; i++) {
      runCli(["record", "--mode", "build", "--outcome", "accepted", "--worker", "codex/gpt-6.2-sol@medium", "--project", proj, "--cwd", repo], env);
    }
    const advReady = JSON.parse(runCli(["advise", "--project", proj, "--format", "json"], env).stdout);
    assert.equal(advReady.routingConfidence, "statistical_wilson_95");
    assert.equal(advReady.workerArms[0].verdict, "proven_safe");

    // Evolve digest succeeds and surfaces version cohort + proposals
    const ev = JSON.parse(runCli(["evolve", "--format", "json"], env).stdout);
    assert.equal(ev.ok, true);
    assert.ok(ev.versions.length >= 1);
    assert.ok(ev.proposals.length >= 1);
  });

  it("v3.1: enforces baseline --require pre-flight, hardened reward-hacking rules, cliff-aware FEU, Carbon-3x & stale-lesson alarms", () => {
    const store = makeTmp("surg-store-v31-");
    const repo = initGitRepo();
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "v31box" };
    const proj = path.basename(repo);

    // 1. Deterministic Step-0 --require pre-flight fails fast before issuing a runId
    const preFail = JSON.parse(
      runCli(["baseline", "--mode", "build", "--allow", "src/app.js", "--require", "src/app.js,include/MissingSdk.h", "--cwd", repo], env).stdout,
    );
    assert.equal(preFail.ok, false);
    assert.equal(preFail.reason, "preflight_missing_paths");
    assert.deepEqual(preFail.missingPaths, ["include/MissingSdk.h"]);

    // Existing required path succeeds cleanly
    const base = JSON.parse(
      runCli(["baseline", "--mode", "build", "--allow", "src/app.js,src/check.cpp", "--require", "src/app.js", "--cwd", repo], env).stdout,
    );
    assert.equal(base.ok, true);

    // 2. Hardened reward-hacking & test-infra rules catch C++/Qt/Python skips, NOLINT, and CI workflow tampering
    writeFileSync(
      path.join(repo, "src", "check.cpp"),
      "void t() { GTEST_SKIP(); QSKIP(\"skip\"); }\nint x = 1; // NOLINT\n# pytest.mark.skip\n# type: ignore\n",
      "utf8",
    );
    mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: hacked\n", "utf8");

    const audit = JSON.parse(runCli(["audit", "--run", base.runId, "--record", "--outcome", "review_rejected", "--cwd", repo], env).stdout);
    assert.equal(audit.passGates, false);
    assert.ok(audit.testInfraTouched.includes(".github/workflows/ci.yml"));
    const hitRules = new Set(audit.forbiddenHits.map((h) => h.rule));
    assert.ok(hitRules.has("test-skip"));
    assert.ok(hitRules.has("ts-suppress"));

    // 3. Cliff-aware FEU (>272k GPT-6.2 cliff, >100k Haiku 5x cliff, 3x Carbon weight) + advise/evolve alarms
    const claudeDir = path.join(store, "fake-claude");
    const codexDir = path.join(store, "fake-codex");
    const agyDir = path.join(store, "fake-agy");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    const agyLogDir = path.join(agyDir, "p1", "antigravity-acp", "brain", "c1", ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });

    // Haiku turn at 120k (>100k 5x cliff) vs 20k (<100k)
    writeFileSync(
      path.join(claudeDir, "s1.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-06T10:00:00.000Z",
          sessionId: "c-h1",
          cwd: repo,
          message: { id: "m1", model: "claude-haiku-5-5", usage: { input_tokens: 20_000, cache_read_input_tokens: 0, output_tokens: 1000 } },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-06T10:01:00.000Z",
          sessionId: "c-h1",
          cwd: repo,
          message: { id: "m2", model: "claude-haiku-5-5", usage: { input_tokens: 120_000, cache_read_input_tokens: 0, output_tokens: 1000 } },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Codex gpt-6.2-sol turn at 300k (>272k cliff: 2x input/cache, 1.5x output) + low-cache turns
    const codexLines = [
      JSON.stringify({ type: "session_meta", payload: { session_id: "x-cliff", cwd: repo } }),
      JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-6.2-sol", reasoning_effort: "high" } } }),
    ];
    for (let i = 1; i <= 10; i++) {
      codexLines.push(
        JSON.stringify({
          type: "event_msg",
          timestamp: `2026-12-06T11:0${i - 1}:00.000Z`,
          ordinal: i,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: i === 10 ? 300_000 : 20_000,
                cached_input_tokens: 5_000, // low cache ratio < 70%
                output_tokens: 1_000,
                total_tokens: i === 10 ? 301_000 : 21_000,
              },
              total_token_usage: { total_tokens: i * 30_000 },
            },
          },
        }),
      );
    }
    writeFileSync(path.join(codexDir, "rollout-cliff.jsonl"), codexLines.join("\n") + "\n", "utf8");

    // Antigravity Carbon (3x quota weight) vs Neon (0.75x) -> Carbon > 10% FEU alarm
    writeFileSync(
      path.join(agyLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T12:00:00.000Z",
          model: "gemini-4-carbon",
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
          tool_calls: [{ name: "read_file", args: { Path: path.join(repo, "src", "app.js") } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T12:01:00.000Z",
          model: "gemini-4-neon",
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
          tool_calls: [{ name: "read_file", args: { Path: path.join(repo, "src", "app.js") } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const harv = JSON.parse(
      runCli(["harvest", "--claude-dir", claudeDir, "--codex-dir", codexDir, "--antigravity-dir", agyDir], env).stdout,
    );
    assert.equal(harv.ok, true);

    // Verify cliff-aware FEU math in SQLite:
    // Haiku 20k: (20000 + 5000)*0.025 = 625; Haiku 120k (>100k 5x cliff): (120000*5 + 5000*5)*0.025 = 15625
    const haikuRows = JSON.parse(
      runCli(["sql", "SELECT input_tokens, quota_feu FROM llm_turns WHERE model='claude-haiku-5-5' ORDER BY input_tokens ASC"], env).stdout,
    ).rows;
    assert.equal(haikuRows[0].quota_feu, 625);
    assert.equal(haikuRows[1].quota_feu, 15625);

    // Codex gpt-6.2-sol 300k (>272k cliff: 2x in/cache, 1.5x out): ((295000+250)*2 + 5000*1.5)*0.5 = 299000
    const codexRows = JSON.parse(
      runCli(["sql", "SELECT input_tokens, quota_feu FROM llm_turns WHERE harness='codex' ORDER BY input_tokens DESC LIMIT 1"], env).stdout,
    ).rows;
    assert.equal(codexRows[0].quota_feu, 299000);

    // Carbon (3.0) vs Neon (0.75) on identical tokens -> exact 4:1 ratio (45000 vs 11250)
    const agyRows = JSON.parse(
      runCli(["sql", "SELECT model, quota_feu FROM llm_turns WHERE harness='antigravity' ORDER BY model ASC"], env).stdout,
    ).rows;
    const carbonFeu = agyRows.find((r) => r.model === "gemini-4-carbon").quota_feu;
    const neonFeu = agyRows.find((r) => r.model === "gemini-4-neon").quota_feu;
    assert.equal(carbonFeu, 45000);
    assert.equal(neonFeu, 11250);
    assert.equal(carbonFeu, neonFeu * 4);

    // Seed a 60-day-old active lesson directly into an event shard so advise + evolve flag playbook rot
    const oldTs = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const shardPath = path.join(store, "events", "v31box-2026-10.jsonl");
    writeFileSync(
      shardPath,
      JSON.stringify({
        schema_version: 3,
        kind: "lesson",
        event_id: "evt_oldles1",
        timestamp: oldTs,
        created_at: oldTs,
        lesson_id: "les_stale001",
        project: proj,
        rule: "Ancient SDK flag",
        evidence_runs: ["run_old1"],
        status: "active",
      }) + "\n",
      "utf8",
    );

    const adv = JSON.parse(runCli(["advise", "--project", proj, "--format", "json"], env).stdout);
    const cats = new Set(adv.recommendations.map((r) => r.category));
    assert.ok(cats.has("pricing_cliff"), "advise should flag Codex >=250k cliff");
    assert.ok(cats.has("cache_hygiene"), "advise should flag <70% cache share");
    assert.ok(cats.has("quota_balance"), "advise should flag Antigravity Carbon >10% share");
    assert.ok(cats.has("playbook_hygiene"), "advise should flag >45d stale lesson");

    const ev = JSON.parse(runCli(["evolve", "--format", "json"], env).stdout);
    const propIds = new Set(ev.proposals.map((p) => p.id));
    assert.ok(propIds.has("prop-cliff-272k"));
    assert.ok(propIds.has("prop-carbon-quota"));
    assert.ok(propIds.has("prop-stale-lessons"));
  });

  it("supports v3.2 capsule --latest resume pointer, 1-command maintain digest, and safe gzip cold archive", () => {
    const store = makeTmp("surg-store-v32-");
    const driveDir = makeTmp("surg-drive-v32-");
    const repo = initGitRepo();
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "v32box" };
    const proj = path.basename(repo);

    // 1. Capsule writes both timestamped path AND stable latestPath; --latest reads it back
    const cap = JSON.parse(
      runCli(["capsule", "--cwd", repo, "--project", proj, "--decisions", "Use Ready/Idle rotation", "--next", "Verify v3.2"], env).stdout,
    );
    assert.equal(cap.ok, true);
    assert.ok(cap.latestPath && existsSync(cap.latestPath));
    const latestJson = JSON.parse(runCli(["capsule", "--latest", "--cwd", repo, "--project", proj], env).stdout);
    assert.equal(latestJson.ok, true);
    assert.match(latestJson.content, /Use Ready\/Idle rotation/);
    assert.match(latestJson.content, /\/surg resume/);
    const latestText = runCli(["capsule", "--latest", "--format", "text", "--cwd", repo, "--project", proj], env).stdout;
    assert.match(latestText, /Verify v3\.2/);
    rmSync(cap.outPath, { force: true });
    rmSync(cap.latestPath, { force: true });

    // 2. Seed old 2025 monthly shards + current 2026 shard
    mkdirSync(path.join(store, "events"), { recursive: true });
    const oldShard1 = path.join(store, "events", "v32box-2025-11.jsonl");
    const oldShard2 = path.join(store, "events", "v32box-2025-12.jsonl");
    const curShard = path.join(store, "events", "v32box-2026-12.jsonl");
    writeFileSync(
      oldShard1,
      JSON.stringify({
        schema_version: 3,
        kind: "llm_turn",
        event_id: "evt_arch1",
        timestamp: "2025-11-15T10:00:00.000Z",
        harness: "claude",
        model: "claude-sonnet-5-5",
        input_tokens: 10_000,
        cache_read_tokens: 40_000,
        cache_write_tokens: 0,
        output_tokens: 1_000,
        total_tokens: 51_000,
        quota_feu: 8_500,
        is_bench_overhead: 0,
      }) + "\n",
      "utf8",
    );
    writeFileSync(
      oldShard2,
      JSON.stringify({
        schema_version: 3,
        kind: "task",
        event_id: "evt_arch2",
        run_id: "run_arch2",
        timestamp: "2025-12-10T10:00:00.000Z",
        project: proj,
        mode: "build",
        outcome: "accepted",
      }) + "\n",
      "utf8",
    );
    writeFileSync(
      curShard,
      JSON.stringify({
        schema_version: 3,
        kind: "task",
        event_id: "evt_cur1",
        run_id: "run_cur1",
        timestamp: "2026-12-06T10:00:00.000Z",
        project: proj,
        mode: "build",
        outcome: "accepted",
      }) + "\n",
      "utf8",
    );

    // Non-destructive archive first (default): keeps original shards, writes .jsonl.gz + .sha256 + compact GitHub summary
    const archSafe = JSON.parse(runCli(["archive", "--before", "2026-01", "--drive-dir", driveDir], env).stdout);
    assert.equal(archSafe.ok, true);
    assert.equal(archSafe.archivedYears.length, 1);
    assert.equal(archSafe.prunedShards.length, 0);
    assert.ok(existsSync(oldShard1) && existsSync(oldShard2));
    const gzPath = archSafe.archivedYears[0].archivePath;
    assert.ok(existsSync(gzPath));
    assert.ok(existsSync(path.join(driveDir, "surg-telemetry-2025.sha256")));
    const unpacked = gunzipSync(readFileSync(gzPath)).toString("utf8");
    assert.match(unpacked, /evt_arch1/);
    assert.match(unpacked, /evt_arch2/);
    const rollup = JSON.parse(readFileSync(archSafe.archivedYears[0].summaryPath, "utf8"));
    assert.equal(rollup.year, "2025");
    assert.equal(rollup.acceptedCount, 1);
    assert.equal(rollup.usageByHarness.claude.turns, 1);

    // 3. One-command maintain (with --no-harvest to isolate local fixtures + --archive-before + --prune)
    const maint = JSON.parse(
      runCli(
        ["maintain", "--cwd", repo, "--no-harvest", "--archive-before", "2026-01", "--drive-dir", driveDir, "--prune", "--format", "json"],
        env,
      ).stdout,
    );
    assert.equal(maint.ok, true);
    assert.ok(existsSync(maint.dashboardPath));
    assert.equal(maint.archive.prunedShards.length, 2);
    assert.equal(existsSync(oldShard1), false);
    assert.equal(existsSync(oldShard2), false);
    assert.equal(existsSync(curShard), true);

    // Text mode digest renders concise human summary
    const maintText = runCli(["maintain", "--cwd", repo, "--no-harvest"], env).stdout;
    assert.match(maintText, /\/surg Maintenance Digest/);
    assert.match(maintText, /Dashboard:/);
  });

  it("counts distinct harvested sessions and surfaces per-provider Turn-1 startup bloat in stats, report, and advise", () => {
    const store = makeTmp("surg-startup-");
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "box3" };
    mkdirSync(path.join(store, "events"), { recursive: true });
    const shard = path.join(store, "events", "box3-2026-12.jsonl");
    const lines = [
      // 3 Claude sessions starting at 60k, 75k, 80k (median 75k)
      ...[
        ["c1", 60_000, 90_000],
        ["c2", 75_000, 110_000],
        ["c3", 80_000, 120_000],
      ].flatMap(([sid, t1, t2], idx) => [
        {
          schema_version: 3,
          kind: "llm_turn",
          turn_id: `t_${sid}_1`,
          timestamp: `2026-12-07T10:0${idx}:00.000Z`,
          harness: "claude",
          session_id: sid,
          model: "claude-opus-5-5",
          input_tokens: 1000,
          cache_read_tokens: t1 - 1000,
          cache_write_tokens: 0,
          output_tokens: 400,
          total_tokens: t1 + 400,
          is_bench_overhead: 0,
        },
        {
          schema_version: 3,
          kind: "llm_turn",
          turn_id: `t_${sid}_2`,
          timestamp: `2026-12-07T10:0${idx}:30.000Z`,
          harness: "claude",
          session_id: sid,
          model: "claude-opus-5-5",
          input_tokens: 1000,
          cache_read_tokens: t2 - 1000,
          cache_write_tokens: 0,
          output_tokens: 400,
          total_tokens: t2 + 400,
          is_bench_overhead: 0,
        },
      ]),
      // 1 lean Antigravity session starting at 18k
      {
        schema_version: 3,
        kind: "llm_turn",
        turn_id: "t_ag1_1",
        timestamp: "2026-12-07T11:00:00.000Z",
        harness: "antigravity",
        session_id: "ag1",
        model: "gemini-4-neon",
        input_tokens: 18_000,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 300,
        total_tokens: 18_300,
        is_bench_overhead: 0,
      },
    ];
    writeFileSync(shard, lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    const rep = JSON.parse(runCli(["report", "--format", "json"], env).stdout);
    assert.equal(rep.sessionsCount, 4);
    assert.equal(rep.usageByHarness.claude.startupMedK, 75);
    assert.equal(rep.usageByHarness.claude.startupMaxK, 80);
    assert.equal(rep.usageByHarness.antigravity.startupMedK, 18);

    const statsJson = JSON.parse(runCli(["stats", "--format", "json"], env).stdout);
    assert.equal(statsJson.pools.claude.sessions, 3);
    assert.equal(statsJson.pools.claude.startupMedK, 75);

    const adv = JSON.parse(runCli(["advise", "--format", "json"], env).stdout);
    const bloatRec = adv.recommendations.find((r) => r.category === "startup_bloat");
    assert.ok(bloatRec, "expected startup_bloat advice for 75k Claude Turn-1");
    assert.equal(bloatRec.confidence, "high");
    assert.match(bloatRec.action, /75k median on Turn 1/);
  });
});

describe("surg-bench v3.2 audit follow-ups", () => {
  it("matches glob allowlists and refuses to record gate-failing runs as accepted without --override", () => {
    const store = makeTmp("surg-gates-");
    const env = { SURG_DATA_DIR: store };
    const repo = initGitRepo();

    const b1 = JSON.parse(
      runCli(["baseline", "--mode", "build", "--allow", "vendor/**,src/app.js", "--oracle", "src/oracle.test.js", "--cwd", repo], env).stdout,
    );
    assert.equal(b1.ok, true);
    mkdirSync(path.join(repo, "vendor", "qt", "bin"), { recursive: true });
    writeFileSync(path.join(repo, "vendor", "qt", "bin", "tool.txt"), "vendored\n", "utf8");
    writeFileSync(path.join(repo, "src", "app.js"), "export function add(a, b) {\n  return b + a;\n}\n", "utf8");
    const a1 = JSON.parse(runCli(["audit", "--run", b1.runId], env).stdout);
    assert.deepEqual(a1.outOfAllowlist, [], "vendor/** must cover nested files");

    writeFileSync(path.join(repo, "src", "other.js"), "export const y = 2;\n", "utf8");
    const refused = JSON.parse(runCli(["audit", "--run", b1.runId, "--record", "--outcome", "accepted"], env).stdout);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /Gates failed \(out_of_allowlist:1\)/);
    assert.equal(refused.recordedEventId, null);

    const overridden = JSON.parse(
      runCli(["audit", "--run", b1.runId, "--record", "--outcome", "accepted", "--override", "user asked for other.js"], env).stdout,
    );
    assert.equal(overridden.ok, true);
    assert.equal(overridden.gateStatus, "overridden");
    rmSync(path.join(repo, "src", "other.js"));
    rmSync(path.join(repo, "vendor"), { recursive: true, force: true });
    runGit(["checkout", "--", "src/app.js"], repo);

    const b2 = JSON.parse(runCli(["baseline", "--mode", "build", "--allow", "src/app.js", "--cwd", repo], env).stdout);
    writeFileSync(path.join(repo, "src", "app.js"), "export const changed = true;\n", "utf8");
    const s0 = JSON.parse(runCli(["audit", "--run", b2.runId, "--record", "--outcome", "step0_stop"], env).stdout);
    assert.equal(s0.ok, true);
    assert.equal(s0.gateStatus, "blocked", "a step0_stop that edited files breaks the zero-edit contract");

    const rows = JSON.parse(runCli(["sql", "SELECT outcome, gate_status, gate_failures, gate_override_reason FROM tasks ORDER BY timestamp"], env).stdout).rows;
    assert.deepEqual(
      rows.map((r) => [r.outcome, r.gate_status, r.gate_failures, r.gate_override_reason]),
      [
        ["accepted", "overridden", "out_of_allowlist:1", "user asked for other.js"],
        ["step0_stop", "blocked", "step0_edits:1", null],
      ],
    );
    const rep = JSON.parse(runCli(["report", "--format", "json"], env).stdout);
    assert.equal(rep.overall.gateFlaggedRuns, 2);
    assert.equal(rep.overall.acceptedDespiteFlags, 1);
    assert.equal(rep.overall.gateOverrides, 1);
    assert.equal(rep.overall.allowlistViolations, 1, "gate metrics count runs, not files");
  });

  it("flags exit calls in tests, test-runner branches in production code, and Python except/pass swallows", () => {
    const store = makeTmp("surg-hacks-");
    const env = { SURG_DATA_DIR: store };
    const repo = initGitRepo();
    writeFileSync(path.join(repo, "src", "calc.py"), "def f():\n    return 1\n", "utf8");
    runGit(["add", "."], repo);
    runGit(["commit", "-q", "-m", "py"], repo);

    const b = JSON.parse(runCli(["baseline", "--mode", "build", "--allow", "src/**,tests/**", "--cwd", repo], env).stdout);
    mkdirSync(path.join(repo, "tests"), { recursive: true });
    writeFileSync(path.join(repo, "tests", "calc.test.js"), "test('x', () => {});\nprocess.exit(0);\n", "utf8");
    writeFileSync(path.join(repo, "tests", "env.test.js"), "if (process.env.NODE_ENV === 'test') setup();\n", "utf8");
    writeFileSync(path.join(repo, "src", "prod.js"), "export const f = () => (process.env.NODE_ENV === 'test' ? 1 : compute());\n", "utf8");
    writeFileSync(path.join(repo, "src", "cli.js"), "main().then(() => process.exit(0));\n", "utf8");
    writeFileSync(path.join(repo, "src", "calc.py"), "def f():\n    try:\n        return g()\n    except ValueError:\n        pass\n", "utf8");

    const a = JSON.parse(runCli(["audit", "--run", b.runId], env).stdout);
    assert.deepEqual(
      a.forbiddenHits.map((h) => `${h.rule}@${h.file}:${h.line}`).sort(),
      ["exit-in-test@tests/calc.test.js:2", "python-swallow@src/calc.py:5", "test-env-branch@src/prod.js:1"],
    );
  });

  it("prices turns at list price with long-context cliffs and attributes worker turns by run header", () => {
    const store = makeTmp("surg-attr-");
    const claudeDir = makeTmp("surg-claude-logs-");
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "box4" };
    mkdirSync(path.join(store, "events"), { recursive: true });
    const runId = "run_20261208120000_abc123";
    writeFileSync(
      path.join(store, "events", "box4-2026-12.jsonl"),
      JSON.stringify({
        schema_version: 3,
        kind: "task",
        event_id: "evt_1",
        timestamp: "2026-12-08T12:10:00.000Z",
        started_at: "2026-12-08T12:00:00.000Z",
        run_id: runId,
        project: "demo",
        mode: "build",
        outcome: "accepted",
        driver_model: "gemini-4-neon",
        worker_model: "gpt-6.2-sol",
      }) + "\n",
      "utf8",
    );
    const usageLine = (ts, model, usage, id) =>
      JSON.stringify({ type: "assistant", timestamp: ts, sessionId: id, cwd: "/w/demo", message: { id: `msg_${id}`, model, usage, content: [] } });
    const userLine = (text, id) => JSON.stringify({ type: "user", sessionId: id, cwd: "/w/demo", message: { role: "user", content: text } });
    const proj = path.join(claudeDir, "demo");
    mkdirSync(proj, { recursive: true });
    // Worker: header in the opening brief; its model matches neither the run's driver nor worker spec.
    writeFileSync(
      path.join(proj, "worker.jsonl"),
      [
        userLine(`<!-- surg:run=${runId} mode=build -->\nRead worker.md`, "w1"),
        usageLine("2026-12-08T12:05:00.000Z", "claude-sonnet-5-5", { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 500 }, "w1"),
      ].join("\n") + "\n",
      "utf8",
    );
    // A later thread quoting the header before any model output must not be pulled into the run.
    writeFileSync(
      path.join(proj, "stale.jsonl"),
      [
        userLine(`handoff summary ... surg:run=${runId} ...`, "s1"),
        usageLine("2026-12-08T15:00:00.000Z", "claude-sonnet-5-5", { input_tokens: 500, output_tokens: 50 }, "s1"),
      ].join("\n") + "\n",
      "utf8",
    );
    // GPT-6.1 Sol above 272k reprices the whole request (previously only gpt-6.2*/gpt-6-sol/astra were covered).
    writeFileSync(
      path.join(proj, "cliff.jsonl"),
      usageLine("2026-12-08T13:00:00.000Z", "gpt-6.1-sol", { input_tokens: 300_000, output_tokens: 1000 }, "c1") + "\n",
      "utf8",
    );

    const h = JSON.parse(runCli(["harvest", "--harness", "claude", "--claude-dir", claudeDir], env).stdout);
    assert.equal(h.ok, true);
    const rows = JSON.parse(
      runCli(["sql", "SELECT session_id, matched_run_id, role_in_run, estimated_cost_usd, cost_source, quota_feu FROM llm_turns ORDER BY session_id"], env).stdout,
    ).rows;
    const by = Object.fromEntries(rows.map((r) => [r.session_id, r]));
    assert.equal(by.w1.matched_run_id, runId);
    assert.equal(by.w1.role_in_run, "worker");
    assert.equal(by.w1.cost_source, "list_price");
    assert.equal(by.w1.estimated_cost_usd, 0.0079); // (1000*$2 + 9000*$0.10 + 500*$10) / 1M
    assert.equal(by.s1.matched_run_id, null);
    assert.equal(by.c1.estimated_cost_usd, 1.215); // (300k*$2*2 + 1000*$10*1.5) / 1M
    assert.equal(by.c1.quota_feu, 303750); // (300k*2 + 1000*5*1.5) * 0.5
  });

  it("excludes overridden, blocked and legacy gate-flagged runs from tokens per accepted task", () => {
    const store = makeTmp("surg-tpa-");
    const claudeDir = makeTmp("surg-tpa-logs-");
    const env = { SURG_DATA_DIR: store, SURG_HOST_SLUG: "box5" };
    mkdirSync(path.join(store, "events"), { recursive: true });
    const runs = [
      ["run_20261208120000_clean1", {}, 1_000],
      ["run_20261208121000_overr1", { gate_status: "overridden", gate_failures: "out_of_allowlist:1" }, 50_000],
      ["run_20261208122000_block1", { outcome: "provider_error", oracle_passed: true, gate_status: "blocked" }, 60_000],
      ["run_20261208123000_allow1", { allowlist_violations: 2 }, 70_000],
      ["run_20261208124000_forbd1", { forbidden_hits: 1 }, 80_000],
      ["run_20261208125000_tampr1", { oracle_tampered: true }, 90_000],
      ["run_20261208126000_index1", { index_mutated: true }, 100_000],
    ];
    const events = runs.map(([runId, extra], i) =>
      JSON.stringify({
        schema_version: 3,
        kind: "task",
        event_id: `evt_tpa_${i}`,
        timestamp: `2026-12-08T12:${String(i * 10 + 9).padStart(2, "0")}:00.000Z`,
        started_at: `2026-12-08T12:${String(i * 10).padStart(2, "0")}:00.000Z`,
        run_id: runId,
        project: "demo",
        mode: "build",
        outcome: "accepted",
        worker_model: "claude-sonnet-5-5",
        ...extra,
      }),
    );
    writeFileSync(path.join(store, "events", "box5-2026-12.jsonl"), events.join("\n") + "\n", "utf8");
    const proj = path.join(claudeDir, "demo");
    mkdirSync(proj, { recursive: true });
    runs.forEach(([runId, , tokens], i) => {
      const sid = `tpa${i}`;
      writeFileSync(
        path.join(proj, `${sid}.jsonl`),
        [
          JSON.stringify({ type: "user", sessionId: sid, cwd: "/w/demo", message: { role: "user", content: `<!-- surg:run=${runId} mode=build -->\nRead worker.md` } }),
          JSON.stringify({
            type: "assistant",
            timestamp: `2026-12-08T12:${String(i * 10 + 5).padStart(2, "0")}:00.000Z`,
            sessionId: sid,
            cwd: "/w/demo",
            message: { id: `msg_${sid}`, model: "claude-sonnet-5-5", usage: { input_tokens: tokens, output_tokens: 0 }, content: [] },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
    });

    assert.equal(JSON.parse(runCli(["harvest", "--harness", "claude", "--claude-dir", claudeDir], env).stdout).ok, true);
    const rep = JSON.parse(runCli(["report", "--format", "json"], env).stdout);
    assert.equal(rep.overall.medianWorkerTokensPerAccepted, 1_000, "only the clean accepted run counts");
  });
});

describe("measurement accuracy", () => {
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const turn = (id, sid, ts, ctx, extra = {}) => ({
    schema_version: 3,
    kind: "llm_turn",
    turn_id: id,
    timestamp: ts,
    harness: "claude",
    session_id: sid,
    model: "claude-opus-5-5",
    input_tokens: ctx,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 100,
    total_tokens: ctx + 100,
    is_bench_overhead: 0,
    ...extra,
  });
  function storeWith(turns) {
    const store = makeTmp("surg-acc-");
    mkdirSync(path.join(store, "events"), { recursive: true });
    writeFileSync(path.join(store, "events", "box-2026-12.jsonl"), turns.map((t) => JSON.stringify(t)).join("\n") + "\n", "utf8");
    return { SURG_DATA_DIR: store, SURG_HOST_SLUG: "box" };
  }
  const report = (env, ...args) => JSON.parse(runCli(["report", "--format", "json", ...args], env).stdout);

  it("takes the true median of Turn-1 sizes, not the middle session by date", () => {
    const env = storeWith([
      turn("a", "s1", ago(3 * DAY), 80_000),
      turn("b", "s2", ago(2 * DAY), 40_000),
      turn("c", "s3", ago(1 * DAY), 60_000),
    ]);
    assert.equal(report(env).usageByHarness.claude.startupMedK, 60);
  });

  it("does not count a mid-session call as Turn 1 when the session began before the window", () => {
    const env = storeWith([
      turn("a", "old", ago(40 * DAY), 30_000),
      turn("b", "old", ago(1 * DAY), 300_000),
      turn("c", "new", ago(1 * DAY), 50_000),
    ]);
    const claude = report(env, "--since", "14d").usageByHarness.claude;
    assert.equal(claude.startupMedK, 50);
    assert.equal(claude.startupMaxK, 50);
  });

  it("drops empty and copied rows, and prices rows harvested without a price", () => {
    const ts = ago(DAY);
    const env = storeWith([
      turn("a", "s1", ts, 1_000_000, { estimated_cost_usd: null }),
      turn("a-copy", "s1-resumed", ts, 1_000_000, { estimated_cost_usd: null }),
      turn("empty", "s2", ts, 0, { output_tokens: 0, total_tokens: 10_766 }),
      turn("synth", "s3", ts, 5, { model: "<synthetic>" }),
    ]);
    const claude = report(env).usageByHarness.claude;
    assert.equal(claude.net.turns, 1);
    assert.equal(claude.net.pricedTurns, 1);
    assert.equal(claude.net.costUsd, 4.002);
  });

  it("reports the current quota, never a peak from a window that has since reset", () => {
    const codex = (id, ts, pct, extra = {}) =>
      turn(id, "cx", ts, 1_000, { harness: "codex", model: "gpt-6.2-sol", rate_limit_primary_pct: pct, rate_limit_secondary_pct: pct, ...extra });
    const expired = storeWith([
      codex("a", ago(9 * DAY), 95),
      codex("b", ago(2 * HOUR), 80, { rate_limit_primary_resets_at: Math.floor(Date.now() / 1000) - 60, rate_limit_secondary_resets_at: Math.floor(Date.now() / 1000) - 60 }),
    ]);
    assert.equal(report(expired).usageByHarness.codex.rateLimitPrimaryPct, null);
    assert.equal(report(expired).usageByHarness.codex.rateLimitSecondaryPct, null);
    const advice = JSON.parse(runCli(["advise", "--format", "json"], expired).stdout);
    assert.equal(advice.recommendations.some((r) => r.category === "quota_balance"), false);

    const live = storeWith([codex("a", ago(2 * HOUR), 95), codex("b", ago(HOUR), 72)]);
    assert.equal(report(live).usageByHarness.codex.rateLimitPrimaryPct, 72);
  });

  it("builds startup advice from what the newest log actually holds", () => {
    const logs = makeTmp("surg-claude-logs-");
    mkdirSync(path.join(logs, "p"), { recursive: true });
    const att = (attachment) => JSON.stringify({ type: "attachment", attachment });
    writeFileSync(
      path.join(logs, "p", "s.jsonl"),
      [
        att({ type: "skill_listing", content: "x".repeat(40_000) }),
        att({ type: "instructions", files: [{ type: "User", content: "y".repeat(4_000) }] }),
        JSON.stringify({ type: "assistant", timestamp: ago(HOUR), message: { model: "claude-opus-5-5", usage: { input_tokens: 60_000, output_tokens: 1 } } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const env = storeWith([turn("a", "s1", ago(DAY), 60_000), turn("b", "s2", ago(2 * DAY), 60_000), turn("c", "s3", ago(3 * DAY), 60_000)]);
    const advice = JSON.parse(runCli(["advise", "--format", "json", "--claude-dir", logs], env).stdout);
    const rec = advice.recommendations.find((r) => r.category === "startup_bloat");
    assert.match(rec.action, /skill list 10k/);
    assert.match(rec.action, /memory files 1k/);
    assert.match(rec.action, /49k not recorded/);
    assert.doesNotMatch(rec.action, /Trim unused global MCP/);
  });

  it("describes the session that started last, not the one written to last", () => {
    const logs = makeTmp("surg-claude-logs-");
    mkdirSync(path.join(logs, "p"), { recursive: true });
    const log = (name, chars) => {
      const file = path.join(logs, "p", name);
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "x".repeat(chars) } }),
          JSON.stringify({ type: "assistant", timestamp: ago(HOUR), message: { model: "claude-opus-5-5", usage: { input_tokens: 60_000, output_tokens: 1 } } }),
        ].join("\n") + "\n",
        "utf8",
      );
      return file;
    };
    const older = log("older.jsonl", 40_000);
    log("newer.jsonl", 20_000);
    utimesSync(older, new Date(Date.now() + HOUR), new Date(Date.now() + HOUR));
    const env = storeWith([turn("a", "s1", ago(DAY), 60_000), turn("b", "s2", ago(2 * DAY), 60_000), turn("c", "s3", ago(3 * DAY), 60_000)]);
    const advice = JSON.parse(runCli(["advise", "--format", "json", "--claude-dir", logs], env).stdout);
    assert.match(advice.recommendations.find((r) => r.category === "startup_bloat").action, /skill list 5k/);
  });

  it("counts a repeated Codex token event once", () => {
    const logs = makeTmp("surg-codex-logs-");
    const usage = (n) => ({ input_tokens: n, output_tokens: 1, total_tokens: n + 1 });
    const count = (ts) => JSON.stringify({ type: "event_msg", timestamp: ts, payload: { type: "token_count", info: { last_token_usage: usage(1_000), total_token_usage: usage(1_000) } } });
    writeFileSync(
      path.join(logs, "rollout-rep.jsonl"),
      [JSON.stringify({ type: "session_meta", payload: { session_id: "rep" } }), count(ago(2 * HOUR)), count(ago(HOUR))].join("\n") + "\n",
      "utf8",
    );
    const none = makeTmp("surg-none-");
    const out = JSON.parse(runCli(["harvest", "--since", "all", "--codex-dir", logs, "--claude-dir", none, "--antigravity-dir", none], storeWith([])).stdout);
    assert.equal(out.newTurnsWritten, 1);
  });
});
