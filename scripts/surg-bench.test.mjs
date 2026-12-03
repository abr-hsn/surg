import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
