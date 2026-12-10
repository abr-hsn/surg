import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  compressCommandOutput,
  evaluatePulse,
  formatPassivePulseFooter,
  toolCodeOutline,
  toolReadSlice,
  toolRunCompact,
  toolSearchCompact,
  toolSurgGate,
} from "./surg-mcp.mjs";

const SERVER = fileURLToPath(new URL("./surg-mcp.mjs", import.meta.url));
const tmpDirs = [];

function makeTmp(prefix) {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe("surg-mcp token-compression tools", () => {
  it("extracts compact JS/C++ symbol outlines and slices exact symbol bodies", () => {
    const dir = makeTmp("surg-mcp-");
    const cppPath = path.join(dir, "clip.cpp");
    const body = [
      "namespace probar {",
      "class ClipEngine {",
      "public:",
      "  bool centerToArtboard(int id) {",
      "    int x = id * 2;",
      "    return x > 0;",
      "  }",
      "};",
      ...Array.from({ length: 120 }, (_, i) => `// filler comment line ${i}`),
      "int helperFn(int v) {",
      "  return v + 1;",
      "}",
      "}",
    ].join("\n");
    writeFileSync(cppPath, body, "utf8");

    const outline = toolCodeOutline({ path: cppPath });
    assert.equal(outline.isError, false);
    assert.match(outline.text, /ClipEngine/);
    assert.match(outline.text, /helperFn/);
    assert.ok(outline.text.split("\n").length < 20);

    const slice = toolReadSlice({ path: cppPath, symbol: "helperFn" });
    assert.equal(slice.isError, false);
    assert.match(slice.text, /int helperFn/);
    assert.match(slice.text, /return v \+ 1/);
    assert.ok(slice.text.split("\n").length <= 6);

    const dirOutline = toolCodeOutline({ path: dir });
    assert.match(dirOutline.text, /clip\.cpp/);
  });

  it("groups and caps search_compact hits", () => {
    const dir = makeTmp("surg-mcp-srch-");
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    writeFileSync(path.join(dir, "sub", "a.ts"), "export function alpha() { return 42; }\n", "utf8");
    const res = toolSearchCompact({ query: "alpha", path: dir, max_matches: 10 });
    assert.equal(res.isError, false);
    assert.match(res.text, /1 hit\(s\)/);
    assert.match(res.text, /sub\/a\.ts/);
  });

  it("compresses noisy passing/failing outputs 60-95% and saves raw logs to temp", () => {
    const noisyPass = [
      ...Array.from({ length: 150 }, (_, i) => `\x1b[32m[INFO]\x1b[0m compiling object_${i}.o`),
      "same warning line",
      "same warning line",
      "same warning line",
      "100% tests passed, 0 tests failed out of 6",
    ].join("\n");
    const cPass = compressCommandOutput(noisyPass, 0, 15, "auto");
    assert.ok(cPass.savedPct >= 80);
    assert.ok(cPass.lines.some((l) => l.includes("100% tests passed")));

    const noisyFail = [
      ...Array.from({ length: 100 }, (_, i) => `ok test_${i}`),
      "src/app.ts:42:5 - error TS2322: Type 'string' is not assignable to type 'number'.",
      "  const x: number = 'bad';",
      "  note: expected numeric handle",
      "  candidate: int handle(int)",
      ...Array.from({ length: 50 }, () => "trailing noise"),
    ].join("\n");
    const cFail = compressCommandOutput(noisyFail, 1, 15, "auto");
    assert.ok(cFail.lines.some((l) => l.includes("TS2322")));
    assert.ok(cFail.lines.some((l) => l.includes("candidate: int handle(int)")));

    const runRes = toolRunCompact({ command: 'node -e "for(let i=0;i<80;i++) console.log(i); console.log(\'OK\')"', max_lines: 10 });
    assert.equal(runRes.isError, false);
    assert.match(runRes.text, /exit=0/);
    const logMatch = /log=(\S+)/.exec(runRes.text);
    assert.ok(logMatch && existsSync(logMatch[1]));
  });

  it("rejects unallowlisted surg_gate actions and speaks valid MCP JSON-RPC 2.0 over stdio", async () => {
    const bad = toolSurgGate({ action: "git-sync" });
    assert.equal(bad.isError, true);

    const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const responses = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "code_outline", arguments: { path: SERVER, max_symbols: 10 } } },
    ];
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + "\n");
    child.stdin.end();

    await new Promise((resolve) => child.on("close", resolve));
    assert.equal(responses.length, 3);
    assert.equal(responses[0].result.serverInfo.name, "surg-mcp");
    assert.equal(responses[1].result.tools.length, 6);
    const gateSchema = responses[1].result.tools.find((t) => t.name === "surg_gate");
    assert.ok(gateSchema.inputSchema.properties.action.enum.includes("maintain"));
    assert.ok(gateSchema.inputSchema.properties.action.enum.includes("archive"));
    assert.equal(responses[2].result.isError, false);
    assert.match(responses[2].result.content[0].text, /OUTLINE/);
  });

  it("enforces v3.1 EOQ session_pulse thresholds, cache-thrash, pricing-cliff, and Carbon-3x alarms", () => {
    const g = evaluatePulse({ harness: "claude", model: "claude-opus-5-5", turns: 8, lastCtx: 42_000, ctxSum: 280_000, peakCtx: 42_000, cacheSum: 250_000, inputPool: 280_000 });
    assert.equal(g.status, "green");
    assert.equal(g.alarms.length, 0);

    const y = evaluatePulse({ harness: "claude", model: "claude-opus-5-5", turns: 16, lastCtx: 60_000, ctxSum: 700_000, peakCtx: 60_000, cacheSum: 350_000, inputPool: 700_000 });
    assert.equal(y.status, "yellow");
    assert.ok(y.alarms.some((a) => a.includes("CACHE_THRASH")));

    const rCodex = evaluatePulse({ harness: "codex", model: "gpt-6.2-sol", turns: 12, lastCtx: 260_000, ctxSum: 1_500_000, peakCtx: 260_000, cacheSum: 1_300_000, inputPool: 1_500_000 });
    assert.equal(rCodex.status, "red");
    assert.ok(rCodex.alarms.some((a) => a.includes("CLIFF_272K")));

    const rHaiku = evaluatePulse({ harness: "claude", model: "claude-haiku-5-5", turns: 6, lastCtx: 95_000, ctxSum: 400_000, peakCtx: 95_000, cacheSum: 360_000, inputPool: 400_000 });
    assert.equal(rHaiku.status, "red");
    assert.ok(rHaiku.alarms.some((a) => a.includes("CLIFF_100K")));

    const rCarbon = evaluatePulse({ harness: "antigravity", model: "gemini-4-carbon", turns: 5, lastCtx: 40_000, ctxSum: 180_000, peakCtx: 40_000, cacheSum: 160_000, inputPool: 180_000 });
    assert.equal(rCarbon.status, "green");
    assert.ok(rCarbon.alarms.some((a) => a.includes("CARBON_3X_QUOTA")));
    assert.match(formatPassivePulseFooter(rCarbon), /CARBON_3X_QUOTA/);
  });

  it("adapts session_pulse thresholds for high-startup harnesses, enforces Codex 75k cap, and formats passive red footers", () => {
    // Claude starting at 75k should stay green on Turn 2 (+7k growth), warn STARTUP_BLOAT, and turn red at +65k growth
    const cStart = evaluatePulse({
      harness: "claude",
      model: "claude-opus-5-5",
      turns: 2,
      startupCtx: 75_000,
      lastCtx: 82_000,
      ctxSum: 157_000,
      peakCtx: 82_000,
      cacheSum: 75_000,
      inputPool: 157_000,
    });
    assert.equal(cStart.status, "green");
    assert.equal(cStart.startup_ctx_k, 75);
    assert.equal(cStart.delta_ctx_k, 7);
    assert.ok(cStart.alarms.some((a) => a.includes("STARTUP_BLOAT")));
    assert.equal(formatPassivePulseFooter(cStart), "");

    const cRed = evaluatePulse({
      harness: "claude",
      model: "claude-opus-5-5",
      turns: 14,
      startupCtx: 75_000,
      lastCtx: 142_000,
      ctxSum: 1_500_000,
      peakCtx: 142_000,
      cacheSum: 1_400_000,
      inputPool: 1_500_000,
    });
    assert.equal(cRed.status, "red");
    assert.match(formatPassivePulseFooter(cRed), /SURG PULSE RED.*142k \(\+67k from 75k\).*rotate <next task>/);

    // Codex turns red at 75k to stay well below the 272k pricing cliff
    const codexCap = evaluatePulse({
      harness: "codex",
      model: "gpt-6.2-sol",
      turns: 10,
      startupCtx: 34_000,
      lastCtx: 76_000,
      ctxSum: 550_000,
      peakCtx: 76_000,
      cacheSum: 500_000,
      inputPool: 550_000,
    });
    assert.equal(codexCap.status, "red");
    assert.match(formatPassivePulseFooter(codexCap), /SURG PULSE RED.*76k/);
  });
});

describe("session_pulse reads the caller's own session", () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
  });

  function fakeHome() {
    const home = mkdtempSync(path.join(os.tmpdir(), "surg-home-"));
    dirs.push(home);
    const claude = path.join(home, ".claude", "projects", "p");
    const codex = path.join(home, ".codex", "sessions", "2026", "12", "10");
    mkdirSync(claude, { recursive: true });
    mkdirSync(codex, { recursive: true });
    const cl = (ctx) => JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", usage: { input_tokens: ctx } } }) + "\n";
    const cx = (ctx) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: ctx } } } }) + "\n";
    // Written in this order so another session's log is always the newest on disk.
    writeFileSync(path.join(claude, "mine.jsonl"), cl(20_000));
    writeFileSync(path.join(codex, "rollout-x-thread-mine.jsonl"), cx(30_000));
    writeFileSync(path.join(claude, "other.jsonl"), cl(200_000));
    writeFileSync(path.join(codex, "rollout-x-thread-other.jsonl"), cx(250_000));
    const later = new Date(Date.now() + 5_000);
    utimesSync(path.join(claude, "other.jsonl"), later, later);
    utimesSync(path.join(codex, "rollout-x-thread-other.jsonl"), later, later);
    return home;
  }

  function pulse(clientName, meta, env) {
    const home = fakeHome();
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: clientName } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "session_pulse", arguments: {}, _meta: meta } },
    ].map((m) => JSON.stringify(m)).join("\n") + "\n";
    const res = spawnSync(process.execPath, [SERVER], {
      input,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: "", ...env },
    });
    return JSON.parse(res.stdout.trim().split("\n")[1]).result.content[0].text;
  }

  it("uses CLAUDE_CODE_SESSION_ID for Claude Code", () => {
    assert.match(pulse("claude-code", {}, { CLAUDE_CODE_SESSION_ID: "mine" }), /harness=claude.*calls=1 .*last_ctx=20k/);
  });

  it("uses the thread id Codex sends with each call", () => {
    assert.match(pulse("codex-mcp-client", { threadId: "thread-mine" }, {}), /harness=codex.*last_ctx=30k/);
  });

  it("says it cannot tell instead of reporting another session", () => {
    assert.match(pulse("claude-code", {}, { CLAUDE_CODE_SESSION_ID: "gone" }), /PULSE \[UNKNOWN\]/);
  });
});
