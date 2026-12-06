import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  compressCommandOutput,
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
      ...Array.from({ length: 50 }, () => "trailing noise"),
    ].join("\n");
    const cFail = compressCommandOutput(noisyFail, 1, 15, "auto");
    assert.ok(cFail.lines.some((l) => l.includes("TS2322")));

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
    assert.equal(responses[2].result.isError, false);
    assert.match(responses[2].result.content[0].text, /OUTLINE/);
  });
});
