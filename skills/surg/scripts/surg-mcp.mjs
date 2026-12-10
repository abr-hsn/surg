#!/usr/bin/env node
/**
 * surg-mcp.mjs — Zero-dependency MCP server (stdio JSON-RPC 2.0) delivering
 * always-on token compression, symbol-level code reading, live context-budget
 * monitoring, and 1-call /surg gate access across T3 Code, Claude, Codex, and
 * Antigravity.
 *
 * Schema footprint: 6 tools (~471 tokens total) -> pays for itself on turn 1.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER_NAME = "surg-mcp";
const SERVER_VERSION = "3.3.0";
const IS_WINDOWS = process.platform === "win32";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH_CLI = path.join(HERE, "surg-bench.mjs");

const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "target",
  ".worktrees",
  ".cache",
  "coverage",
]);

const ALLOWED_GATE_ACTIONS = new Set([
  "recon",
  "baseline",
  "oracle",
  "audit",
  "capsule",
  "maintain",
  "archive",
  "stats",
  "advise",
  "evolve",
  "lesson",
  "rework",
]);

// --- 1. Symbol-Level Code Outline & Targeted Slice Reader ---

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SEP_LINE_RE = /^[\s=\-*_~#]{6,}$/;

function detectLang(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) return "js";
  if ([".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx"].includes(ext)) return "cpp";
  if (ext === ".py") return "py";
  if (ext === ".rs") return "rs";
  if (ext === ".go") return "go";
  if ([".cs", ".java", ".kt"].includes(ext)) return "cstyle";
  if ([".md", ".mdx"].includes(ext)) return "md";
  return "generic";
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

function extractSymbols(filePath, lines) {
  const lang = detectLang(filePath);
  const raw = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;

    let match = null;
    if (lang === "js") {
      match =
        /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/.exec(
          trimmed,
        ) ||
        (/^\s{2,4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/.exec(line) &&
          !/^\s*(?:if|for|while|switch|catch|return|else)\b/.test(line)
          ? /^\s{2,4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(line)
          : null);
    } else if (lang === "cpp") {
      match =
        /^(?:template\s*<[^>]+>\s*)?(?:class|struct|namespace|enum(?:\s+class)?)\s+([A-Za-z_][\w:]*)/.exec(trimmed) ||
        (/^([A-Za-z_][\w:*&<>\s]*?)\s+([A-Za-z_~][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:\{|$)/.exec(
          trimmed,
        ) &&
          !/^(?:if|for|while|switch|catch|return|else|delete)\b/.test(trimmed)
          ? /^.+?\s+([A-Za-z_~][\w:~]*)\s*\(/.exec(trimmed)
          : null);
    } else if (lang === "py") {
      match = /^(?:async\s+def|def|class)\s+([A-Za-z_][\w]*)/.exec(trimmed);
    } else if (lang === "rs") {
      match = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod|type)\s+([A-Za-z_][\w<>]*)/.exec(
        trimmed,
      );
    } else if (lang === "go") {
      match = /^(?:func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)|type\s+([A-Za-z_][\w]*)\s+(?:struct|interface))/.exec(trimmed);
    } else if (lang === "cstyle") {
      match =
        /^(?:public|private|protected|internal|static|abstract|sealed|virtual|override|async|\s)*(?:class|interface|struct|record|enum)\s+([A-Za-z_][\w]*)/.exec(
          trimmed,
        ) ||
        /^(?:public|private|protected|internal)\s+(?:static\s+)?(?:async\s+)?[\w<>\[\]?]+\s+([A-Za-z_][\w]*)\s*\(/.exec(
          trimmed,
        );
    } else if (lang === "md") {
      match = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    }

    if (match) {
      const name = match[1] || match[2] || match[3] || trimmed.slice(0, 48);
      raw.push({
        name: lang === "md" ? `${match[1]} ${match[2]}` : name,
        line: i + 1,
        sig: trimmed.length > 100 ? trimmed.slice(0, 97) + "..." : trimmed,
        indent: line.length - line.trimStart().length,
      });
    }
  }

  // Estimate symbol end lines from brace balance (brace languages) or next sibling symbol
  const isBraceLang = ["js", "cpp", "rs", "go", "cstyle"].includes(lang);
  for (let s = 0; s < raw.length; s++) {
    const startIdx = raw[s].line - 1;
    const nextLine = s + 1 < raw.length ? raw[s + 1].line - 1 : lines.length;
    let endLine = Math.max(raw[s].line, nextLine);
    if (isBraceLang) {
      let depth = 0;
      let sawBrace = false;
      const limit = Math.min(lines.length, startIdx + 300);
      for (let j = startIdx; j < limit; j++) {
        for (const ch of lines[j]) {
          if (ch === "{") {
            depth++;
            sawBrace = true;
          } else if (ch === "}") {
            depth--;
          }
        }
        if (sawBrace && depth <= 0) {
          endLine = j + 1;
          break;
        }
      }
    } else if (lang === "py") {
      const baseIndent = raw[s].indent;
      endLine = raw[s].line;
      for (let j = startIdx + 1; j < lines.length; j++) {
        const t = lines[j].trim();
        if (!t) continue;
        const ind = lines[j].length - lines[j].trimStart().length;
        if (ind <= baseIndent) break;
        endLine = j + 1;
      }
    }
    raw[s].endLine = endLine;
  }
  return raw;
}

export function toolCodeOutline({ path: targetPath, max_symbols = 80 }) {
  if (!targetPath) return { isError: true, text: "path is required" };
  const abs = path.resolve(targetPath);
  if (!existsSync(abs)) return { isError: true, text: `Path not found: ${abs}` };
  const st = statSync(abs);

  if (st.isFile()) {
    const buf = readFileSync(abs);
    if (isBinaryBuffer(buf)) return { isError: false, text: `Binary file (${st.size} bytes): ${abs}` };
    const lines = buf.toString("utf8").split(/\r?\n/);
    const syms = extractSymbols(abs, lines);
    const cap = Math.max(10, Math.min(200, Number(max_symbols) || 80));
    const shown = syms.slice(0, cap);
    const out = [
      `OUTLINE ${abs} (${lines.length} lines, ${syms.length} symbols${syms.length > cap ? `, showing first ${cap}` : ""})`,
    ];
    for (const s of shown) {
      out.push(`L${s.line}-${s.endLine}: ${s.sig}`);
    }
    if (!shown.length) {
      out.push("(no structured symbols matched; first 15 non-empty lines:)");
      lines
        .map((l, idx) => ({ idx: idx + 1, l }))
        .filter((x) => x.l.trim())
        .slice(0, 15)
        .forEach((x) => out.push(`L${x.idx}: ${x.l.slice(0, 120)}`));
    }
    const savedPct = lines.length > 0 ? Math.max(0, Math.round((1 - out.length / lines.length) * 1000) / 10) : 0;
    out.push(`-- ${out.length}/${lines.length} lines (${savedPct}% saved) --`);
    return { isError: false, text: out.join("\n") };
  }

  // Directory outline (depth <= 3, capped at 100 output lines)
  const files = [];
  function walk(dir, depth) {
    if (depth > 3 || files.length >= 60) return;
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (IGNORE_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile()) files.push(full);
    }
  }
  walk(abs, 0);

  const out = [`DIR OUTLINE ${abs} (${files.length} files scanned)`];
  for (const f of files) {
    if (out.length >= 98) {
      out.push(`... (${files.length - (out.length - 1)} more files omitted)`);
      break;
    }
    const rel = path.relative(abs, f).replace(/\\/g, "/");
    try {
      const fst = statSync(f);
      if (fst.size > 512 * 1024) {
        out.push(`${rel} (${Math.round(fst.size / 1024)}KB)`);
        continue;
      }
      const buf = readFileSync(f);
      if (isBinaryBuffer(buf)) {
        out.push(`${rel} (binary)`);
        continue;
      }
      const lines = buf.toString("utf8").split(/\r?\n/);
      const syms = extractSymbols(f, lines)
        .slice(0, 5)
        .map((s) => `${s.name}@L${s.line}`);
      out.push(`${rel} (${lines.length}L)${syms.length ? `: ${syms.join(", ")}` : ""}`);
    } catch {
      out.push(rel);
    }
  }
  return { isError: false, text: out.join("\n") };
}

export function toolReadSlice({ path: targetPath, start_line, end_line, symbol }) {
  if (!targetPath) return { isError: true, text: "path is required" };
  const abs = path.resolve(targetPath);
  if (!existsSync(abs)) return { isError: true, text: `File not found: ${abs}` };
  const buf = readFileSync(abs);
  if (isBinaryBuffer(buf)) return { isError: true, text: `Binary file cannot be sliced: ${abs}` };
  const lines = buf.toString("utf8").split(/\r?\n/);

  let start = Math.max(1, Number(start_line) || 1);
  let end = Number(end_line) || Math.min(lines.length, start + 99);

  if (symbol) {
    const syms = extractSymbols(abs, lines);
    const q = String(symbol).toLowerCase();
    const hit = syms.find((s) => s.name.toLowerCase() === q) || syms.find((s) => s.name.toLowerCase().includes(q));
    if (!hit) {
      const avail = syms.slice(0, 15).map((s) => `${s.name}@L${s.line}`).join(", ");
      return { isError: true, text: `Symbol "${symbol}" not found in ${abs}. Nearby symbols: ${avail || "(none)"}` };
    }
    start = hit.line;
    end = Math.min(lines.length, hit.endLine, start + 149);
  }

  // Hard cap slice size to 250 lines to prevent accidental context floods
  if (end - start + 1 > 250) end = start + 249;
  end = Math.min(lines.length, Math.max(start, end));

  const out = [`SLICE ${abs} L${start}-${end} of ${lines.length}`];
  for (let i = start - 1; i < end; i++) {
    out.push(`L${i + 1}: ${lines[i]}`);
  }
  return { isError: false, text: out.join("\n") };
}

// --- 2. Compact Grouped Search ---

export function toolSearchCompact({ query, path: targetPath, glob, max_matches = 40 }) {
  if (!query || !targetPath) return { isError: true, text: "query and path are required" };
  const abs = path.resolve(targetPath);
  if (!existsSync(abs)) return { isError: true, text: `Path not found: ${abs}` };
  const cap = Math.max(5, Math.min(100, Number(max_matches) || 40));

  // Prefer ripgrep when available
  const rgArgs = ["--no-heading", "--line-number", "--color", "never", "-S", "--max-count", "20"];
  if (glob) rgArgs.push("--glob", String(glob));
  rgArgs.push("--", String(query), abs);
  const rg = spawnSync("rg", rgArgs, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true });

  const grouped = new Map();
  let totalHits = 0;

  if (!rg.error && (rg.status === 0 || rg.status === 1)) {
    const isFile = statSync(abs).isFile();
    for (const rawLine of (rg.stdout || "").split(/\r?\n/)) {
      if (!rawLine) continue;
      let filePart;
      let lineNum;
      let body;
      if (isFile) {
        const m = /^(\d+):(.*)$/.exec(rawLine);
        if (!m) continue;
        filePart = path.basename(abs);
        lineNum = m[1];
        body = m[2];
      } else {
        const m = /^(.+?):(\d+):(.*)$/.exec(rawLine);
        if (!m) continue;
        filePart = path.relative(abs, m[1]).replace(/\\/g, "/");
        lineNum = m[2];
        body = m[3];
      }
      totalHits++;
      if (totalHits <= cap) {
        if (!grouped.has(filePart)) grouped.set(filePart, []);
        const clipped = body.trim();
        grouped.get(filePart).push(`L${lineNum}: ${clipped.length > 140 ? clipped.slice(0, 137) + "..." : clipped}`);
      }
    }
  } else {
    // Pure-Node fallback search
    let re;
    try {
      re = new RegExp(String(query), /[A-Z]/.test(String(query)) ? "" : "i");
    } catch {
      re = new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
    const scanFile = (f) => {
      try {
        const st = statSync(f);
        if (st.size > 1024 * 1024) return;
        const buf = readFileSync(f);
        if (isBinaryBuffer(buf)) return;
        const rel = statSync(abs).isFile() ? path.basename(abs) : path.relative(abs, f).replace(/\\/g, "/");
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            totalHits++;
            if (totalHits <= cap) {
              if (!grouped.has(rel)) grouped.set(rel, []);
              const clipped = lines[i].trim();
              grouped.get(rel).push(`L${i + 1}: ${clipped.length > 140 ? clipped.slice(0, 137) + "..." : clipped}`);
            }
          }
        }
      } catch {}
    };
    const walk = (d, depth) => {
      if (depth > 8) return;
      if (statSync(d).isFile()) {
        scanFile(d);
        return;
      }
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (IGNORE_DIRS.has(e.name)) continue;
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile()) scanFile(full);
      }
    };
    walk(abs, 0);
  }

  const out = [`SEARCH "${query}" in ${abs}: ${totalHits} hit(s) across ${grouped.size} file(s)${totalHits > cap ? ` (showing first ${cap})` : ""}`];
  for (const [file, hits] of grouped.entries()) {
    out.push(`  ${file}:`);
    for (const h of hits) out.push(`    ${h}`);
  }
  return { isError: false, text: out.join("\n") };
}

// --- 3. RTK-Style Compact Command Runner ---

const ERROR_LINE_RE =
  /(?:\berror\b|\bfatal\b|\bFAIL(?:ED)?\b|✖|\bAssertionError\b|\bException\b|Traceback|CMake Error|TS\d{4}:|C\d{4}:|LNK\d+|undefined (?:reference|symbol)|ERR_|panic:)/i;
const SUMMARY_LINE_RE =
  /(?:\bpass(?:ed|ing)?\b|\bfail(?:ed|ures?)?\b|\btests?\b|\bsuites?\b|100%|\bBuilt target\b|\bOK\b|\bDone\b|0 errors?|warnings?)/i;

export function compressCommandOutput(rawOutput, exitCode, maxLines = 35, filterMode = "auto") {
  const cap = Math.max(8, Math.min(120, Number(maxLines) || 35));
  const rawLines = String(rawOutput || "").split(/\r?\n/);

  // 1. Strip ANSI + carriage-return progress rewrites + blank/separator noise
  const cleaned = [];
  for (const rawLine of rawLines) {
    const afterCr = rawLine.includes("\r") ? rawLine.split("\r").pop() : rawLine;
    const stripped = afterCr.replace(ANSI_RE, "").trimEnd();
    if (!stripped.trim() || SEP_LINE_RE.test(stripped)) continue;
    cleaned.push(stripped.length > 220 ? stripped.slice(0, 217) + "..." : stripped);
  }

  // 2. Collapse consecutive identical lines
  const deduped = [];
  for (const line of cleaned) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.line === line) prev.count++;
    else deduped.push({ line, count: 1 });
  }
  const flat = deduped.map((d) => (d.count > 1 ? `${d.line} (x${d.count})` : d.line));

  let selected;
  if (filterMode === "raw_tail" || flat.length <= cap) {
    selected = flat.slice(-cap);
  } else if (exitCode !== 0) {
    // Failure mode: capture error/failure blocks + wider context (i-1..i+3) to avoid lossy CLI-proxy clipping + tail
    const keepIdx = new Set();
    for (let i = 0; i < flat.length; i++) {
      if (ERROR_LINE_RE.test(flat[i])) {
        if (i > 0) keepIdx.add(i - 1);
        for (let k = i; k <= Math.min(flat.length - 1, i + 3); k++) keepIdx.add(k);
      }
    }
    const tailCount = Math.min(10, Math.floor(cap / 3));
    for (let i = Math.max(0, flat.length - tailCount); i < flat.length; i++) keepIdx.add(i);
    const ordered = [...keepIdx].sort((a, b) => a - b);
    selected = ordered.slice(-cap).map((i) => flat[i]);
  } else {
    // Success mode: keep summary lines + compact tail
    const keepIdx = new Set();
    for (let i = 0; i < flat.length; i++) {
      if (SUMMARY_LINE_RE.test(flat[i])) keepIdx.add(i);
    }
    const tailCount = Math.min(12, cap);
    for (let i = Math.max(0, flat.length - tailCount); i < flat.length; i++) keepIdx.add(i);
    const ordered = [...keepIdx].sort((a, b) => a - b);
    selected = ordered.slice(-cap).map((i) => flat[i]);
  }

  const savedPct = rawLines.length > 0 ? Math.max(0, Math.round((1 - selected.length / rawLines.length) * 1000) / 10) : 0;
  return { rawLineCount: rawLines.length, keptLineCount: selected.length, savedPct, lines: selected };
}

export function toolRunCompact({ command, cwd, max_lines = 35, filter_mode = "auto", timeout_ms = 180_000 }) {
  if (!command) return { isError: true, text: "command is required" };
  const workdir = cwd ? path.resolve(cwd) : process.cwd();
  const t0 = Date.now();
  const shell = IS_WINDOWS ? "powershell" : "sh";
  const shellArgs = IS_WINDOWS ? ["-NoProfile", "-Command", String(command)] : ["-c", String(command)];
  const res = spawnSync(shell, shellArgs, {
    cwd: workdir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: Math.max(5000, Math.min(600_000, Number(timeout_ms) || 180_000)),
    windowsHide: true,
  });
  const exitCode = res.status ?? (res.error ? 1 : 0);
  const durationMs = Date.now() - t0;
  const combined = `${res.stdout || ""}${res.stderr ? (res.stdout ? "\n" : "") + res.stderr : ""}`;
  const logPath = path.join(os.tmpdir(), `surg-run-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.log`);
  writeFileSync(logPath, combined, "utf8");

  const comp = compressCommandOutput(combined, exitCode, max_lines, filter_mode);
  const header = `RUN exit=${exitCode} | ${durationMs}ms | ${comp.keptLineCount}/${comp.rawLineCount} lines (${comp.savedPct}% saved) | log=${logPath}`;
  return {
    isError: false,
    text: [header, ...comp.lines].join("\n"),
  };
}

// --- 4. Live Context-Budget Watchdog (`session_pulse`) ---

function findNewestLog(roots, matchFn, maxDepth = 6) {
  let best = null;
  function walk(dir, depth) {
    if (depth > maxDepth || !existsSync(dir)) return;
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (matchFn(e.name, full)) {
        try {
          const st = statSync(full);
          if (!best || st.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: st.mtimeMs, size: st.size };
        } catch {}
      }
    }
  }
  for (const r of roots) walk(r, 0);
  return best;
}

export function evaluatePulse({
  harness = "none",
  model = null,
  turns = 0,
  lastCtx = 0,
  ctxSum = 0,
  peakCtx = 0,
  cacheSum = 0,
  inputPool = 0,
  startupCtx = null,
}) {
  const lastK = Math.round((lastCtx / 1000) * 10) / 10;
  const avgK = turns ? Math.round((ctxSum / turns / 1000) * 10) / 10 : 0;
  const peakK = Math.round((peakCtx / 1000) * 10) / 10;
  const startupK = startupCtx != null && startupCtx > 0 ? Math.round((startupCtx / 1000) * 10) / 10 : null;
  const deltaK = startupK != null ? Math.round(Math.max(0, lastK - startupK) * 10) / 10 : null;
  const cachePct = inputPool ? Math.round((cacheSum / inputPool) * 1000) / 10 : null;
  const m = String(model || "").toLowerCase();
  const isCodex = harness === "codex" || /gpt-6\.2|gpt-6-(?:astra|sol)/.test(m);
  // Startup-aware EOQ C_max* thresholds: keep Codex <=75k, standard <=85k, and avoid false Turn-1 red on high-startup harnesses (e.g. Claude >=45k Turn-1)
  let status;
  if (startupK != null && startupK >= 45 && !isCodex) {
    status = deltaK >= 65 || lastK >= 150 || turns >= 25 ? "red" : deltaK >= 35 || lastK >= 110 || turns >= 15 ? "yellow" : "green";
  } else {
    const redK = isCodex ? 75 : 85;
    status = lastK >= redK || turns >= 25 ? "red" : lastK >= 55 || turns >= 15 ? "yellow" : "green";
  }
  const alarms = [];
  if (startupK != null && startupK >= 45) {
    alarms.push(`STARTUP_BLOAT (${startupK}k on Turn 1): run surg_gate(advise) to see what is loaded before trimming.`);
  }
  if (turns >= 3 && cachePct !== null && cachePct < 70) {
    alarms.push("CACHE_THRASH (<70%): avoid mid-thread effort/model flips, dynamic Token-0 strings, or >5m build stalls.");
  }
  if (isCodex && lastK >= 250) {
    alarms.push("CLIFF_272K: at/near OpenAI 272k cliff (API list price 2x input above it); rotate via State Capsule now.");
  }
  if (m.includes("haiku") && lastK >= 90) {
    alarms.push("CLIFF_100K: at/near Claude Haiku 100k cliff (5x all tokens); rotate or switch tier now.");
  }
  if (harness === "antigravity" && m.includes("carbon")) {
    alarms.push("CARBON_3X_QUOTA: Gemini 4 Carbon carries ~4x Neon / ~8x Hydrogen quota weight; prefer Neon/Hydrogen or Claude/Codex.");
  }
  const action =
    status === "red"
      ? "STOP AT VERIFIED BOUNDARY: pause and offer 'rotate' (Ready/Idle) or 'rotate <next task>' (auto-run) via State Capsule."
      : status === "yellow"
        ? "Tighten context: use code_outline/read_slice/run_compact, offload bulky work to a worker, and prepare State Capsule."
        : "continue";
  return {
    harness,
    model,
    turns,
    startup_ctx_k: startupK,
    delta_ctx_k: deltaK,
    last_ctx_k: lastK,
    avg_ctx_k: avgK,
    peak_ctx_k: peakK,
    cache_hit_pct: cachePct,
    status,
    alarms,
    action,
  };
}

export function formatPassivePulseFooter(pulse) {
  if (!pulse) return "";
  const criticalAlarms = (pulse.alarms || []).filter((a) => /^(CLIFF_|CARBON_3X_QUOTA)/.test(a));
  if (pulse.status !== "red" && criticalAlarms.length === 0) return "";
  const growth = pulse.startup_ctx_k != null ? ` (+${pulse.delta_ctx_k}k from ${pulse.startup_ctx_k}k)` : "";
  const alarmTag = criticalAlarms.length ? ` | ${criticalAlarms[0].split(":")[0]}` : "";
  return `\n[SURG PULSE ${pulse.status.toUpperCase()} | ${pulse.last_ctx_k}k${growth} · ${pulse.turns} calls${alarmTag} | Pause at next clean boundary and offer 'rotate' or 'rotate <next task>']`;
}

// Claude Code and Codex both identify the calling session. Reading "the newest log on disk" instead
// reports whichever other session wrote last.
function callerLog(home, { client, meta }) {
  const thread = meta?.threadId || meta?.["x-codex-turn-metadata"]?.thread_id;
  if (thread) {
    const file = findNewestLog([path.join(home, ".codex", "sessions")], (n) => n.endsWith(`${thread}.jsonl`), 4);
    return { harness: "codex", file };
  }
  if (client === "claude-code") {
    const id = process.env.CLAUDE_CODE_SESSION_ID;
    const file = id ? findNewestLog([path.join(home, ".claude", "projects")], (n) => n === `${id}.jsonl`, 4) : null;
    return { harness: "claude", file };
  }
  return null;
}

function readActiveSessionPulse(caller = {}) {
  const home = os.homedir();
  const own = callerLog(home, caller);
  if (own && !own.file) {
    const action = "Could not find this session's log, so there is no context reading.";
    return { active: null, pulse: { ...evaluatePulse({ harness: own.harness }), status: "unknown", action } };
  }
  const candidates = own ? [own] : [
    {
      harness: "antigravity",
      file: findNewestLog([path.join(home, ".t3", "userdata", "providers", "antigravity")], (n) => n === "transcript.jsonl", 6),
    },
    {
      harness: "claude",
      file: findNewestLog([path.join(home, ".claude", "projects")], (n) => n.endsWith(".jsonl"), 4),
    },
    {
      harness: "codex",
      file: findNewestLog([path.join(home, ".codex", "sessions")], (n) => n.endsWith(".jsonl"), 4),
    },
  ]
    .filter((c) => c.file && (own || !caller.client || c.harness === "antigravity"))
    .sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);

  const active = candidates[0];
  let pulse = evaluatePulse({});

  if (active) {
    const lines = readFileSync(active.file.path, "utf8").split(/\r?\n/).filter(Boolean);
    let turns = 0;
    let ctxSum = 0;
    let lastCtx = 0;
    let peakCtx = 0;
    let startupCtx = null;
    let cacheSum = 0;
    let inputPool = 0;
    let lastModel = null;

    for (const raw of lines) {
      let o;
      try {
        o = JSON.parse(raw);
      } catch {
        continue;
      }
      if (active.harness === "antigravity" && o.type === "PLANNER_RESPONSE" && (!o.status || o.status === "DONE")) {
        const ctx = (o.input_tokens || 0) + (o.cache_read_tokens || 0);
        if (ctx === 0) continue;
        turns++;
        if (startupCtx === null) startupCtx = ctx;
        lastCtx = ctx;
        ctxSum += ctx;
        if (ctx > peakCtx) peakCtx = ctx;
        cacheSum += o.cache_read_tokens || 0;
        inputPool += ctx;
        if (o.model) lastModel = o.model;
      } else if (active.harness === "claude" && o.type === "assistant" && o.message?.usage) {
        const u = o.message.usage;
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (ctx === 0) continue;
        turns++;
        if (startupCtx === null) startupCtx = ctx;
        lastCtx = ctx;
        ctxSum += ctx;
        if (ctx > peakCtx) peakCtx = ctx;
        cacheSum += u.cache_read_input_tokens || 0;
        inputPool += ctx;
        if (o.message?.model) lastModel = o.message.model;
      } else if (active.harness === "codex" && o.type === "event_msg" && o.payload?.type === "token_count" && o.payload?.info?.last_token_usage) {
        const u = o.payload.info.last_token_usage;
        const ctx = u.input_tokens || 0;
        if (ctx === 0) continue;
        turns++;
        if (startupCtx === null) startupCtx = ctx;
        lastCtx = ctx;
        ctxSum += ctx;
        if (ctx > peakCtx) peakCtx = ctx;
        cacheSum += u.cached_input_tokens || 0;
        inputPool += ctx;
      } else if (active.harness === "codex" && o.type === "turn_context" && o.payload?.model) {
        lastModel = o.payload.model;
      }
    }

    pulse = evaluatePulse({ harness: active.harness, model: lastModel, turns, lastCtx, ctxSum, peakCtx, cacheSum, inputPool, startupCtx });
  }

  return { active, pulse };
}

let passivePulseCache = { key: "", checkedAt: 0, footer: "" };
function getPassivePulseFooter(caller) {
  if (process.env.SURG_DISABLE_PASSIVE_PULSE === "1") return "";
  const now = Date.now();
  const key = caller.meta?.threadId || "";
  if (key === passivePulseCache.key && now - passivePulseCache.checkedAt < 30_000) return passivePulseCache.footer;
  let footer = "";
  try {
    const { active, pulse } = readActiveSessionPulse(caller);
    if (active && now - active.file.mtimeMs <= 180_000) {
      footer = formatPassivePulseFooter(pulse);
    }
  } catch {}
  passivePulseCache = { key, checkedAt: now, footer };
  return footer;
}

export function toolSessionPulse({ cwd, project }, caller) {
  const { pulse } = readActiveSessionPulse(caller);

  // Pull active repo gotchas via surg-bench lesson list (fast, compact)
  const targetProj = project || (cwd ? path.basename(path.resolve(cwd)) : null);
  let gotchas = [];
  if (targetProj && existsSync(BENCH_CLI)) {
    const res = spawnSync(process.execPath, [BENCH_CLI, "lesson", "list", "--project", targetProj, "--format", "json"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status === 0 && res.stdout) {
      try {
        gotchas = (JSON.parse(res.stdout).lessons || []).map((l) => l.rule);
      } catch {}
    }
  }

  const startupPart = pulse.startup_ctx_k != null ? ` | startup=${pulse.startup_ctx_k}k (+${pulse.delta_ctx_k}k)` : "";
  const lines = [
    `PULSE [${pulse.status.toUpperCase()}] harness=${pulse.harness}${pulse.model ? `/${pulse.model}` : ""} | calls=${pulse.turns} | last_ctx=${pulse.last_ctx_k}k (avg=${pulse.avg_ctx_k}k, peak=${pulse.peak_ctx_k}k)${startupPart} | cache=${pulse.cache_hit_pct ?? "—"}%`,
    `ACTION: ${pulse.action}`,
  ];
  for (const a of pulse.alarms) lines.push(`ALARM: ${a}`);
  if (gotchas.length) {
    lines.push(`GOTCHAS (${targetProj}):`);
    for (const g of gotchas.slice(0, 6)) lines.push(`  - ${g}`);
  }
  return { isError: false, text: lines.join("\n") };
}

// --- 5. Thin Allowlisted Wrapper for `surg-bench.mjs` ---

export function toolSurgGate({ action, args = [], cwd }) {
  if (!action || !ALLOWED_GATE_ACTIONS.has(String(action))) {
    return { isError: true, text: `Unsupported action "${action}". Allowed: ${[...ALLOWED_GATE_ACTIONS].join(", ")}` };
  }
  if (!existsSync(BENCH_CLI)) return { isError: true, text: `surg-bench.mjs not found at ${BENCH_CLI}` };
  const safeArgs = Array.isArray(args) ? args.map(String) : [];
  const res = spawnSync(process.execPath, [BENCH_CLI, String(action), ...safeArgs], {
    cwd: cwd ? path.resolve(cwd) : process.cwd(),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    timeout: 120_000,
  });
  const out = (res.stdout || "").trim() || (res.stderr || "").trim() || `(exit ${res.status})`;
  return { isError: res.status !== 0 && action !== "baseline" && action !== "oracle", text: out };
}

// --- MCP Tool Definitions (Terse, < 750 tokens total!) ---

const TOOLS = [
  {
    name: "code_outline",
    description: "Symbol/heading outline of a file or dir (10x-30x smaller than full reads). Use before reading large files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file/directory path" },
        max_symbols: { type: "integer", description: "Max symbols (default 80)" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_slice",
    description: "Read exact line range or named symbol body (capped <=250L) instead of whole files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer" },
        end_line: { type: "integer" },
        symbol: { type: "string", description: "Optional symbol name to locate and slice" },
      },
      required: ["path"],
    },
  },
  {
    name: "search_compact",
    description: "Compact file-grouped code search (capped hits + clipped lines) to prevent grep floods.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        max_matches: { type: "integer", description: "Default 40, max 100" },
      },
      required: ["query", "path"],
    },
  },
  {
    name: "run_compact",
    description: "Run build/test/CLI command, compress noise 60-95%, save full log to temp, return exit + failures/tail.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        max_lines: { type: "integer", description: "Default 35" },
        filter_mode: { type: "string", enum: ["auto", "test", "build", "raw_tail"] },
      },
      required: ["command"],
    },
  },
  {
    name: "session_pulse",
    description: "Live context-budget check (<10ms): returns current ctx k, model calls, green/yellow/red capsule alert, and repo gotchas.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        project: { type: "string" },
      },
    },
  },
  {
    name: "surg_gate",
    description: "Run surg-bench.mjs action (recon, baseline, oracle, audit, capsule, maintain, archive, stats, advise, evolve, lesson, rework).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ALLOWED_GATE_ACTIONS] },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
      },
      required: ["action"],
    },
  },
];

let clientName = "";

function handleToolCall(name, args = {}, caller = {}) {
  if (name === "code_outline") return toolCodeOutline(args);
  if (name === "read_slice") return toolReadSlice(args);
  if (name === "search_compact") return toolSearchCompact(args);
  if (name === "run_compact") return toolRunCompact(args);
  if (name === "session_pulse") return toolSessionPulse(args, caller);
  if (name === "surg_gate") return toolSurgGate(args);
  return { isError: true, text: `Unknown tool: ${name}` };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handleMessage(req) {
  if (!req || typeof req !== "object") return;
  const { id, method, params } = req;

  // Notifications have no id -> no response required
  if (id === undefined || id === null) return;

  if (method === "initialize") {
    clientName = params?.clientInfo?.name || "";
    const reqVer = params?.protocolVersion;
    const protocolVersion = ["2024-11-05", "2025-03-26", "2025-06-18"].includes(reqVer) ? reqVer : "2024-11-05";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    });
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    try {
      const toolName = params?.name;
      const caller = { client: clientName, meta: params?._meta };
      const res = handleToolCall(toolName, params?.arguments || {}, caller);
      const passiveFooter = !res.isError && toolName !== "session_pulse" ? getPassivePulseFooter(caller) : "";
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: res.text + passiveFooter }],
          isError: Boolean(res.isError),
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(err?.message || err) }],
          isError: true,
        },
      });
    }
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;
    try {
      handleMessage(JSON.parse(trimmed));
    } catch (err) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
    }
  });
}
