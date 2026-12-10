#!/usr/bin/env node
/**
 * surg-bench.mjs — Zero-overhead git baseline/audit gate + full 3-harness
 * out-of-band usage harvester + git-synced SQLite benchmark database for /surg.
 *
 * Design principles (Node.js 24+ built-in node:sqlite, zero external deps):
 * 1. Hot-path O(1): `baseline` and `audit --record` NEVER open SQLite or scan
 *    logs/shards (~20-35ms). Zero extra LLM turns on activation, inline tasks,
 *    or `surg off`.
 * 2. Complete usage capture (out-of-band `harvest`): parses local Claude Code,
 *    OpenAI Codex, and Google Antigravity JSONL transcripts into normalized
 *    `llm_turns` (uncached input, cache read, cache write 5m/1h, output,
 *    thinking/reasoning tokens, thinking chars, tool names, cost).
 * 3. Heisenbench-proof overhead separation: turns invoking `surg-bench.mjs` are
 *    explicitly flagged `is_bench_overhead=1` so reports show Net, Overhead,
 *    and Gross metrics separately.
 * 4. Git-synced DB: append-only per-host monthly shards (`events/<host>-YYYY-MM.jsonl`)
 *    sync cleanly across machines with zero binary merge conflicts, while local
 *    `surg.sqlite` auto-syncs incrementally on query/report/harvest.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

const SCHEMA_VERSION = 3;
const DEFAULT_SKILL_VERSION = "3.3.0";
const IS_WINDOWS = process.platform === "win32";
const USER_CONFIG_PATH = path.join(os.homedir(), ".surg-config.json");
const MAX_ACTIVE_LESSONS_PER_PROJECT = 10;
const LESSON_STALE_DAYS = 45;

const TEST_INFRA_RE =
  /(^|\/)(conftest\.py|pytest\.ini|setup\.cfg|jest\.config\.[^/]+|vitest\.config\.[^/]+|playwright\.config\.[^/]+|cypress\.config\.[^/]+|package\.json|pyproject\.toml|tsconfig\.json|CMakePresets\.json|\.github\/workflows\/[^/]+)$/i;

const FORBIDDEN_RULES = [
  {
    id: "test-skip",
    re: /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\btest\.fixme\s*\(|\bpytest\.mark\.(?:skip|skipif|xfail)\b|\bunittest\.skip\b|\b(?:GTEST_SKIP|QSKIP)\b|\bt\.Skip\s*\(|#\[ignore\]/,
  },
  {
    id: "ts-suppress",
    re: /@ts-(?:ignore|expect-error|nocheck)\b|eslint-disable(?:-next-line)?\b|#\s*(?:noqa|type:\s*ignore)\b|\bNOLINT(?:NEXTLINE)?\b|#pragma\s+warning\s*\(\s*disable/,
  },
  { id: "sleep-hack", re: /\b(?:time\.sleep|asyncio\.sleep|Thread\.sleep)\s*\(|new\s+Promise\s*\([^)]*setTimeout\b/ },
  { id: "empty-catch", re: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/ },
  // Tested against "<previous added line>\n<line>" so a two-line `except X:` / `pass` is caught once, on the `pass` line.
  {
    id: "python-swallow",
    window: true,
    re: /(?:^|\n)\s*except\b[^:\n]*:\s*(?:\n\s*)?(?:pass|return(?:\s+(?:None|True|False|0))?)\s*(?:#[^\n]*)?$/,
  },
  // A test that exits the process reports success without running its assertions.
  {
    id: "exit-in-test",
    onlyTests: true,
    re: /\b(?:process\.exit|sys\.exit|os\._exit|std::(?:exit|_Exit|quick_exit)|_Exit|quick_exit)\s*\(|(?<![\w.:])exit\s*\(\s*0\s*\)/,
  },
  // Production code that detects the test runner can special-case the oracle.
  {
    id: "test-env-branch",
    skipTests: true,
    re: /\bNODE_ENV\b[^\n]*['"`]test['"`]|['"`]test['"`][^\n]*\bNODE_ENV\b|\b(?:PYTEST_CURRENT_TEST|VITEST|JEST_WORKER_ID)\b/,
  },
];

const TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]*$|[._-](?:test|spec)\.[^/]+$|_test\.[^/]+$|(?:^|\/)(?:conftest\.py|(?:jest|vitest|playwright|cypress)\.config\.[^/]+)$/i;

function forbiddenRuleHits(file, body, prevBody) {
  const isTest = TEST_PATH_RE.test(file);
  const ids = [];
  for (const rule of FORBIDDEN_RULES) {
    if ((rule.onlyTests && !isTest) || (rule.skipTests && isTest)) continue;
    if (rule.re.test(rule.window ? `${prevBody}\n${body}` : body)) ids.push(rule.id);
  }
  return ids;
}

const SURG_RUN_HEADER_RE = /surg:run=(run_[A-Za-z0-9_]+)/;
const MODEL_OUTPUT_LINE_RE = /"type":"assistant"|"role":"assistant"|"type":"(?:reasoning|function_call|agent_message)"|"PLANNER_RESPONSE"/;

// A delegated worker's transcript opens with the Driver's brief, so a run header seen before any model
// output marks the whole file as that run's worker. Later mentions (e.g. the Driver's own dispatch) do not count.
function findWorkerRunHeader(lines) {
  for (const raw of lines) {
    if (!raw) continue;
    if (MODEL_OUTPUT_LINE_RE.test(raw)) return null;
    const m = SURG_RUN_HEADER_RE.exec(raw);
    if (m) return m[1];
  }
  return null;
}

const BENCH_CALL_RE = /surg-bench\.mjs/i;
const BENCH_GATE_RE = /surg-bench\.mjs["']?\s+(?:baseline|audit|oracle|capsule|recon)\b/i;
const EXPLICIT_RUN_RE = /--run(?:=|\s+)(run_[A-Za-z0-9_]+)/;

// quota_feu: subscription-quota weight normalized to Claude Opus 5.5 ($4/$20 = 1.0); override in rates.json under "quota_weights".
// It models plan burn, not API billing (Carbon 3.0 = 4x Neon / 8x Hydrogen on Antigravity; Fable 5.2 = 2x Opus);
// API-equivalent USD lives in estimated_cost_usd (DEFAULT_API_RATES below).
// Always reported alongside primary per-pool token metrics, never as a substitute.
const DEFAULT_QUOTA_WEIGHTS = {
  "gemini-4-carbon": 3.0,
  "claude-fable": 2.0,
  "gpt-6.2-astra": 2.0,
  "gpt-6-astra": 2.0,
  "claude-opus": 1.0,
  "gpt-6.1-terra": 1.0,
  "gemini-4-neon": 0.75,
  "claude-sonnet": 0.5,
  "gpt-6.2-sol": 0.5,
  "gpt-6.1-sol": 0.5,
  "gpt-6-sol": 0.5,
  "gemini-4-hydrogen": 0.38,
  "claude-haiku": 0.025,
  "gpt-6-luna": 0.025,
  "gpt-5.6-luna": 0.025,
  "codex-auto-review": 0.1,
};

// Published API list prices, USD per 1M tokens (Anthropic, OpenAI and Google pricing pages, Dec 2026).
// Feeds estimated_cost_usd; rates.json "models" entries override per model. Unlisted models stay unpriced.
// OpenAI cache_write is the 30-minute write (1.25x); Gemini implicit caching has no write surcharge.
const DEFAULT_API_RATES = {
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 },
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write_5m: 10, cache_write_1h: 16 },
  "claude-opus-5": { input: 5, output: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10 },
  "claude-sonnet-5": { input: 2, output: 10, cache_read: 0.2, cache_write_5m: 2.5, cache_write_1h: 4 },
  "claude-fable-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write_5m: 12.5, cache_write_1h: 20 },
  "gpt-6-sol": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  "gpt-6.1-sol": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  "gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  "gpt-6-astra": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "gpt-6.2-astra": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "gemini-4-carbon": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  "gemini-4-neon": { input: 3, output: 15, cache_read: 0.15, cache_write: 3 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 1.5 },
};
const DEFAULT_RATE_OBJS = new Set(Object.values(DEFAULT_API_RATES));

// Whole-request repricing above a model's long-context threshold: GPT-6 Sol/Astra/Luna 2x input-side and
// 1.5x output above 272k; Claude Haiku 5x on every token category above 100k.
function longContextMultipliers(model, ctxTok) {
  const m = String(model || "").toLowerCase();
  if (/gpt-6(?:\.\d+)?-(?:sol|astra|luna)/.test(m) && ctxTok > 272_000) return { inMult: 2.0, outMult: 1.5 };
  if (m.includes("haiku") && ctxTok > 100_000) return { inMult: 5.0, outMult: 5.0 };
  return { inMult: 1.0, outMult: 1.0 };
}

function classifyBenchCall(text) {
  if (!text || !BENCH_CALL_RE.test(text)) return null;
  return BENCH_GATE_RE.test(text) ? "gate" : "telemetry";
}

function extractExplicitRunId(text) {
  if (!text) return null;
  const m = EXPLICIT_RUN_RE.exec(String(text));
  return m ? m[1] : null;
}

/** Wilson score 95% confidence interval for a binomial proportion. */
function wilsonCI(successes, total, z = 1.96) {
  if (!total || total <= 0) {
    return { n: 0, successes: 0, ratePct: null, loPct: null, hiPct: null, sufficient: false };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  const clamp = (v) => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 10;
  return {
    n: total,
    successes,
    ratePct: clamp(p),
    loPct: clamp(center - half),
    hiPct: clamp(center + half),
    sufficient: total >= 10,
  };
}

// --- Store Resolution ---

function readUserConfig() {
  if (!existsSync(USER_CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(USER_CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function findGitRootUpward(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function getStoreInfo() {
  const envDir = process.env.SURG_DATA_DIR || process.env.ABSTACK_TELEMETRY_DIR;
  if (envDir) {
    const dir = path.resolve(envDir);
    const gitRoot = findGitRootUpward(dir);
    return { dir, gitRoot, gitTracked: Boolean(gitRoot) };
  }
  const cfg = readUserConfig();
  if (cfg.dataDir) {
    const dir = path.resolve(cfg.dataDir);
    const gitRoot = findGitRootUpward(dir);
    return { dir, gitRoot, gitTracked: Boolean(gitRoot) };
  }
  const candidates = [
    path.join(os.homedir(), "abstack-telemetry"),
    IS_WINDOWS
      ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "skillshare", "telemetry", "surg")
      : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "skillshare", "telemetry", "surg"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      const gitRoot = findGitRootUpward(dir);
      return { dir, gitRoot, gitTracked: Boolean(gitRoot) };
    }
  }
  const fallback = path.join(os.homedir(), ".surg");
  return { dir: fallback, gitRoot: null, gitTracked: false };
}

function getHostSlug() {
  const raw = (process.env.SURG_HOST_SLUG || os.hostname() || "local").toLowerCase();
  return raw.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "local";
}

function ensureStoreDirs() {
  const info = getStoreInfo();
  const eventsDir = path.join(info.dir, "events");
  const baselinesDir = path.join(info.dir, "baselines");
  mkdirSync(eventsDir, { recursive: true });
  mkdirSync(baselinesDir, { recursive: true });
  const gitignorePath = path.join(info.dir, ".gitignore");
  if (!existsSync(gitignorePath)) {
    writeFileSync(
      gitignorePath,
      "# Local derived SQLite DB, ephemeral git baselines, cold archives, and generated reports.\n" +
        "# Only events/*.jsonl, archives/summary-*.json, replays/, and rates.json are git-synced.\n" +
        "*.sqlite\n*.sqlite-wal\n*.sqlite-shm\n*.sqlite-journal\nbaselines/\nreports/\ncold-archive/\n",
      "utf8",
    );
  }
  return {
    ...info,
    eventsDir,
    baselinesDir,
    replaysDir: path.join(info.dir, "replays"),
    archivesDir: path.join(info.dir, "archives"),
    reportsDir: path.join(info.dir, "reports"),
    dbPath: path.join(info.dir, "surg.sqlite"),
    ratesPath: path.join(info.dir, "rates.json"),
  };
}

function currentShardPath(eventsDir, isoTimestamp) {
  const ym = String(isoTimestamp).slice(0, 7);
  return path.join(eventsDir, `${getHostSlug()}-${ym}.jsonl`);
}

function listShardFiles(store) {
  const files = [];
  const legacy = path.join(store.dir, "events.jsonl");
  if (existsSync(legacy)) files.push(legacy);
  if (existsSync(store.eventsDir)) {
    for (const name of readdirSync(store.eventsDir).sort()) {
      if (name.endsWith(".jsonl")) files.push(path.join(store.eventsDir, name));
    }
  }
  return files;
}

function makeId(prefix) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `${prefix}_${stamp}_${randomBytes(3).toString("hex")}`;
}

function sha1Hex(str) {
  return createHash("sha1").update(str).digest("hex").slice(0, 20);
}

/** O(1) hot-path write — appends to current monthly shard WITHOUT touching SQLite. */
function appendEventFast(event) {
  const store = ensureStoreDirs();
  const timestamp = event.timestamp || new Date().toISOString();
  const payload = { schema_version: SCHEMA_VERSION, ...event, timestamp };
  const shardPath = currentShardPath(store.eventsDir, timestamp);
  appendFileSync(shardPath, JSON.stringify(payload) + "\n", "utf8");
  return { payload, shardPath, store };
}

// --- Pricing Table (rates.json: USD per 1M tokens) ---

function loadRatesConfig(store) {
  if (!existsSync(store.ratesPath)) return { models: { ...DEFAULT_API_RATES }, quota_weights: DEFAULT_QUOTA_WEIGHTS };
  try {
    const raw = JSON.parse(readFileSync(store.ratesPath, "utf8"));
    return {
      models: { ...DEFAULT_API_RATES, ...(raw.models || {}) },
      quota_weights: { ...DEFAULT_QUOTA_WEIGHTS, ...(raw.quota_weights || {}) },
    };
  } catch {
    return { models: { ...DEFAULT_API_RATES }, quota_weights: DEFAULT_QUOTA_WEIGHTS };
  }
}

function loadRates(store) {
  return loadRatesConfig(store).models;
}

function computeQuotaFeuProxy(turn, quotaWeights = DEFAULT_QUOTA_WEIGHTS) {
  const w = matchModelRate(turn.model, quotaWeights);
  if (typeof w !== "number" || !Number.isFinite(w)) return null;
  const m = String(turn.model || "").toLowerCase();
  const cacheReadMult = m.includes("fable") ? 0.025 : m.includes("haiku") || m.includes("luna") ? 0.1 : 0.05;
  const cw5m = turn.cache_write_5m_tokens || 0;
  const cw1h = turn.cache_write_1h_tokens || 0;
  const cwRem = Math.max(0, (turn.cache_write_tokens || 0) - cw5m - cw1h);
  // Gemini 4 implicit caching and Codex subscriptions carry no cache-write surcharge
  const noWriteSurcharge = turn.harness === "codex" || turn.harness === "antigravity" || m.includes("gemini");
  const cacheWriteWeighted = noWriteSurcharge
    ? (turn.cache_write_tokens || 0) * 1.0
    : (cw5m + cwRem) * 1.25 + cw1h * 2.0;

  const ctxTok = (turn.input_tokens || 0) + (turn.cache_read_tokens || 0) + (turn.cache_write_tokens || 0);
  const { inMult: inCliff, outMult: outCliff } = longContextMultipliers(m, ctxTok);

  const weightedTok =
    ((turn.input_tokens || 0) * 1.0 + (turn.cache_read_tokens || 0) * cacheReadMult + cacheWriteWeighted) * inCliff +
    (turn.output_tokens || 0) * 5.0 * outCliff;
  return Math.round(weightedTok * w * 100) / 100;
}

function matchModelRate(model, rates) {
  if (!model) return null;
  const m = String(model).toLowerCase();
  if (rates[m]) return rates[m];
  // Match longest prefix key (e.g. "claude-opus-5-5", "gemini-4-neon", "gpt-6.2-sol")
  let bestKey = null;
  for (const key of Object.keys(rates)) {
    const k = key.toLowerCase();
    if (m.startsWith(k) || m.includes(k)) {
      if (!bestKey || k.length > bestKey.length) bestKey = key;
    }
  }
  return bestKey ? rates[bestKey] : null;
}

function estimateTurnCostUsd(turn, rates) {
  const r = matchModelRate(turn.model, rates);
  if (!r) return { cost: null, source: "unpriced" };
  const inputRate = r.input ?? 0;
  const cacheReadRate = r.cache_read ?? inputRate * 0.1;
  const cacheWrite5mRate = r.cache_write_5m ?? r.cache_write ?? inputRate * 1.25;
  const cacheWrite1hRate = r.cache_write_1h ?? r.cache_write ?? inputRate * 2.0;
  const outputRate = r.output ?? 0;
  const thinkingRate = r.thinking ?? outputRate;

  const cw5m = turn.cache_write_5m_tokens || 0;
  const cw1h = turn.cache_write_1h_tokens || 0;
  const cwRem = Math.max(0, (turn.cache_write_tokens || 0) - cw5m - cw1h);
  // Note: Claude output_tokens already includes thinking_tokens; Codex reasoning_output_tokens may or may not
  const outTok = turn.output_tokens || 0;
  const thinkTok = turn.thinking_tokens || 0;
  const extraThink = turn.harness === "codex" && thinkTok > outTok ? thinkTok - outTok : 0;
  const ctxTok = (turn.input_tokens || 0) + (turn.cache_read_tokens || 0) + (turn.cache_write_tokens || 0);
  const { inMult, outMult } = longContextMultipliers(turn.model, ctxTok);

  const usd =
    (((turn.input_tokens || 0) * inputRate +
      (turn.cache_read_tokens || 0) * cacheReadRate +
      (cw5m + cwRem) * cacheWrite5mRate +
      cw1h * cacheWrite1hRate) *
      inMult +
      (outTok * outputRate + extraThink * thinkingRate) * outMult) /
    1_000_000;
  return { cost: Math.round(usd * 1_000_000) / 1_000_000, source: DEFAULT_RATE_OBJS.has(r) ? "list_price" : "rates_json" };
}

// --- SQLite Schema & Incremental Sync ---

const SQL_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS _ingest_state (
  file_path TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  line_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _harvest_state (
  source_path TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  last_harvested_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  project TEXT,
  repo_root TEXT,
  is_git INTEGER,
  harness TEXT,
  skill_version TEXT,
  driver_provider TEXT,
  driver_model TEXT,
  driver_effort TEXT,
  worker_provider TEXT,
  worker_model TEXT,
  worker_effort TEXT,
  end_reason TEXT,
  tasks_count INTEGER,
  note TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  event_id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  started_at TEXT,
  session_id TEXT,
  run_id TEXT,
  project TEXT,
  repo_root TEXT,
  skill_version TEXT,
  mode TEXT NOT NULL,
  task_kind TEXT,
  outcome TEXT NOT NULL,
  driver_provider TEXT,
  driver_model TEXT,
  driver_effort TEXT,
  worker_provider TEXT,
  worker_model TEXT,
  worker_effort TEXT,
  routing_reason TEXT,
  strikes_write INTEGER DEFAULT 0,
  step0_stops INTEGER DEFAULT 0,
  oracle_passed INTEGER,
  oracle_tampered INTEGER DEFAULT 0,
  allowlist_violations INTEGER DEFAULT 0,
  index_mutated INTEGER DEFAULT 0,
  forbidden_hits INTEGER DEFAULT 0,
  unresolved_doubts INTEGER DEFAULT 0,
  duration_ms INTEGER,
  tool_elapsed_ms INTEGER,
  files_changed INTEGER,
  new_files INTEGER,
  lines_added INTEGER,
  lines_removed INTEGER,
  driver_turns INTEGER,
  worker_turns INTEGER,
  driver_input_tokens INTEGER,
  driver_cached_tokens INTEGER,
  driver_output_tokens INTEGER,
  worker_input_tokens INTEGER,
  worker_cached_tokens INTEGER,
  worker_output_tokens INTEGER,
  estimated_cost_usd REAL,
  tags_json TEXT,
  note TEXT,
  source_file TEXT,
  base_sha TEXT,
  rework_within_14d INTEGER,
  gate_status TEXT,
  gate_failures TEXT,
  gate_override_reason TEXT
);

CREATE TABLE IF NOT EXISTS llm_turns (
  turn_id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  harness TEXT NOT NULL,
  session_id TEXT,
  project TEXT,
  cwd TEXT,
  model TEXT,
  requested_model TEXT,
  advisor_model TEXT,
  effort TEXT,
  is_sidechain INTEGER DEFAULT 0,
  stop_reason TEXT,
  input_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  cache_write_tokens INTEGER DEFAULT 0,
  cache_write_5m_tokens INTEGER DEFAULT 0,
  cache_write_1h_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  thinking_tokens INTEGER DEFAULT 0,
  thinking_chars INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  context_window INTEGER,
  tool_calls_count INTEGER DEFAULT 0,
  bench_tool_calls INTEGER DEFAULT 0,
  tool_names_json TEXT,
  is_bench_overhead INTEGER DEFAULT 0,
  matched_run_id TEXT,
  role_in_run TEXT,
  estimated_cost_usd REAL,
  cost_source TEXT,
  source_file TEXT,
  origin TEXT,
  bench_call_kind TEXT,
  rate_limit_primary_pct REAL,
  rate_limit_secondary_pct REAL,
  rate_limit_primary_resets_at REAL,
  rate_limit_secondary_resets_at REAL,
  quota_feu REAL
);

CREATE TABLE IF NOT EXISTS annotations (
  event_id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  target_event_id TEXT,
  target_run_id TEXT,
  regression INTEGER,
  quality INTEGER,
  driver_input_tokens INTEGER,
  driver_cached_tokens INTEGER,
  driver_output_tokens INTEGER,
  worker_input_tokens INTEGER,
  worker_cached_tokens INTEGER,
  worker_output_tokens INTEGER,
  estimated_cost_usd REAL,
  tags_json TEXT,
  note TEXT,
  patch_json TEXT
);

CREATE TABLE IF NOT EXISTS lessons (
  lesson_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  rule TEXT NOT NULL,
  evidence_runs_json TEXT NOT NULL DEFAULT '[]',
  check_cmd TEXT,
  dep_spec TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  retired_reason TEXT
);

CREATE TABLE IF NOT EXISTS replay_runs (
  event_id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  replay_set TEXT NOT NULL,
  task_id TEXT NOT NULL,
  variant TEXT NOT NULL,
  run_id TEXT,
  passed INTEGER NOT NULL,
  driver_tokens INTEGER,
  worker_tokens INTEGER,
  duration_ms INTEGER,
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_timestamp ON tasks(timestamp);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project);
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);
CREATE INDEX IF NOT EXISTS idx_turns_timestamp ON llm_turns(timestamp);
CREATE INDEX IF NOT EXISTS idx_turns_harness_model ON llm_turns(harness, model);
CREATE INDEX IF NOT EXISTS idx_turns_project ON llm_turns(project);
CREATE INDEX IF NOT EXISTS idx_turns_run ON llm_turns(matched_run_id);
CREATE INDEX IF NOT EXISTS idx_turns_overhead ON llm_turns(is_bench_overhead);
CREATE INDEX IF NOT EXISTS idx_annotations_event ON annotations(target_event_id);
CREATE INDEX IF NOT EXISTS idx_annotations_run ON annotations(target_run_id);
CREATE INDEX IF NOT EXISTS idx_lessons_project ON lessons(project, status);
CREATE INDEX IF NOT EXISTS idx_replay_set ON replay_runs(replay_set, task_id, variant);
`;

const SQL_VIEWS = `
DROP VIEW IF EXISTS v_tasks;
CREATE VIEW v_tasks AS
SELECT
  t.*,
  (SELECT a.regression FROM annotations a
    WHERE (a.target_event_id = t.event_id OR (t.run_id IS NOT NULL AND a.target_run_id = t.run_id))
      AND a.regression IS NOT NULL ORDER BY a.timestamp DESC LIMIT 1) AS regression,
  (SELECT a.quality FROM annotations a
    WHERE (a.target_event_id = t.event_id OR (t.run_id IS NOT NULL AND a.target_run_id = t.run_id))
      AND a.quality IS NOT NULL ORDER BY a.timestamp DESC LIMIT 1) AS quality,
  (SELECT COUNT(*) FROM llm_turns u WHERE u.matched_run_id = t.run_id AND u.is_bench_overhead = 0) AS harvested_net_turns,
  (SELECT COALESCE(SUM(u.total_tokens), 0) FROM llm_turns u WHERE u.matched_run_id = t.run_id AND u.is_bench_overhead = 0) AS harvested_net_tokens,
  (SELECT COALESCE(SUM(u.total_tokens), 0) FROM llm_turns u WHERE u.matched_run_id = t.run_id AND u.is_bench_overhead = 1) AS harvested_overhead_tokens,
  (SELECT COALESCE(SUM(u.total_tokens), 0) FROM llm_turns u WHERE u.matched_run_id = t.run_id AND u.role_in_run = 'driver' AND u.is_bench_overhead = 0) AS harvested_driver_tokens,
  (SELECT COALESCE(SUM(u.total_tokens), 0) FROM llm_turns u WHERE u.matched_run_id = t.run_id AND u.role_in_run = 'worker' AND u.is_bench_overhead = 0) AS harvested_worker_tokens,
  COALESCE(
    (SELECT a.estimated_cost_usd FROM annotations a
      WHERE (a.target_event_id = t.event_id OR (t.run_id IS NOT NULL AND a.target_run_id = t.run_id))
        AND a.estimated_cost_usd IS NOT NULL ORDER BY a.timestamp DESC LIMIT 1),
    t.estimated_cost_usd,
    (SELECT SUM(u.estimated_cost_usd) FROM llm_turns u WHERE u.matched_run_id = t.run_id AND u.is_bench_overhead = 0)
  ) AS effective_cost_usd
FROM tasks t;

DROP VIEW IF EXISTS v_daily_usage;
CREATE VIEW v_daily_usage AS
SELECT
  substr(timestamp, 1, 10) AS day,
  harness,
  COALESCE(origin, harness) AS origin,
  COALESCE(model, '(unknown)') AS model,
  COALESCE(project, '(unknown)') AS project,
  COUNT(*) AS gross_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN 1 ELSE 0 END) AS net_turns,
  SUM(CASE WHEN bench_call_kind = 'gate' THEN 1 ELSE 0 END) AS gate_turns,
  SUM(CASE WHEN is_bench_overhead = 1 AND COALESCE(bench_call_kind, 'telemetry') != 'gate' THEN 1 ELSE 0 END) AS telemetry_turns,
  SUM(CASE WHEN is_bench_overhead = 1 THEN 1 ELSE 0 END) AS overhead_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN input_tokens ELSE 0 END) AS net_input_tokens,
  SUM(CASE WHEN is_bench_overhead = 0 THEN cache_read_tokens ELSE 0 END) AS net_cache_read_tokens,
  SUM(CASE WHEN is_bench_overhead = 0 THEN cache_write_tokens ELSE 0 END) AS net_cache_write_tokens,
  SUM(CASE WHEN is_bench_overhead = 0 THEN output_tokens ELSE 0 END) AS net_output_tokens,
  SUM(CASE WHEN is_bench_overhead = 0 THEN thinking_tokens ELSE 0 END) AS net_thinking_tokens,
  SUM(CASE WHEN is_bench_overhead = 0 THEN total_tokens ELSE 0 END) AS net_total_tokens,
  SUM(CASE WHEN is_bench_overhead = 1 THEN total_tokens ELSE 0 END) AS overhead_total_tokens,
  SUM(total_tokens) AS gross_total_tokens,
  ROUND(SUM(CASE WHEN is_bench_overhead = 0 THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 6) AS net_cost_usd,
  ROUND(SUM(CASE WHEN is_bench_overhead = 1 THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 6) AS overhead_cost_usd
FROM llm_turns
GROUP BY day, harness, origin, model, project
ORDER BY day DESC, gross_total_tokens DESC;

DROP VIEW IF EXISTS v_model_efficiency;
CREATE VIEW v_model_efficiency AS
SELECT
  harness,
  COALESCE(model, '(unknown)') AS model,
  COUNT(*) AS gross_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN 1 ELSE 0 END) AS net_turns,
  SUM(CASE WHEN bench_call_kind = 'gate' THEN 1 ELSE 0 END) AS gate_turns,
  SUM(CASE WHEN is_bench_overhead = 1 THEN 1 ELSE 0 END) AS overhead_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN input_tokens ELSE 0 END) AS net_input,
  SUM(CASE WHEN is_bench_overhead = 0 THEN cache_read_tokens ELSE 0 END) AS net_cache_read,
  SUM(CASE WHEN is_bench_overhead = 0 THEN cache_write_tokens ELSE 0 END) AS net_cache_write,
  SUM(CASE WHEN is_bench_overhead = 0 THEN output_tokens ELSE 0 END) AS net_output,
  SUM(CASE WHEN is_bench_overhead = 0 THEN thinking_tokens ELSE 0 END) AS net_thinking,
  SUM(CASE WHEN is_bench_overhead = 0 THEN total_tokens ELSE 0 END) AS net_total,
  SUM(CASE WHEN is_bench_overhead = 1 THEN total_tokens ELSE 0 END) AS overhead_total,
  ROUND(AVG(CASE WHEN is_bench_overhead = 0 THEN (input_tokens + cache_read_tokens + cache_write_tokens) / 1000.0 END), 1) AS avg_ctx_k,
  ROUND(MAX(CASE WHEN is_bench_overhead = 0 THEN (input_tokens + cache_read_tokens + cache_write_tokens) / 1000.0 END), 1) AS peak_ctx_k,
  ROUND(
    CASE WHEN SUM(input_tokens + cache_read_tokens + cache_write_tokens) > 0
      THEN 100.0 * SUM(cache_read_tokens) / SUM(input_tokens + cache_read_tokens + cache_write_tokens)
      ELSE 0 END, 1
  ) AS cache_read_pct,
  ROUND(
    CASE WHEN SUM(total_tokens) > 0
      THEN 100.0 * SUM(CASE WHEN is_bench_overhead = 1 THEN total_tokens ELSE 0 END) / SUM(total_tokens)
      ELSE 0 END, 3
  ) AS bench_overhead_pct,
  ROUND(SUM(CASE WHEN is_bench_overhead = 0 THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 4) AS net_cost_usd
FROM llm_turns
GROUP BY harness, model
ORDER BY net_total DESC;
`;

function ensureColumn(db, table, col, ddl) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!existing.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

function migrateSchema(db) {
  ensureColumn(db, "tasks", "base_sha", "TEXT");
  ensureColumn(db, "tasks", "rework_within_14d", "INTEGER");
  ensureColumn(db, "tasks", "gate_status", "TEXT");
  ensureColumn(db, "tasks", "gate_failures", "TEXT");
  ensureColumn(db, "tasks", "gate_override_reason", "TEXT");
  ensureColumn(db, "llm_turns", "origin", "TEXT");
  ensureColumn(db, "llm_turns", "bench_call_kind", "TEXT");
  ensureColumn(db, "llm_turns", "rate_limit_primary_pct", "REAL");
  ensureColumn(db, "llm_turns", "rate_limit_secondary_pct", "REAL");
  ensureColumn(db, "llm_turns", "quota_feu", "REAL");
  ensureColumn(db, "llm_turns", "rate_limit_primary_resets_at", "REAL");
  ensureColumn(db, "llm_turns", "rate_limit_secondary_resets_at", "REAL");
}

function boolToInt(v) {
  if (v === true || v === 1) return 1;
  if (v === false || v === 0) return 0;
  return null;
}

function openDb(store, { rebuild = false } = {}) {
  if (rebuild) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const p = store.dbPath + suffix;
      if (existsSync(p)) rmSync(p, { force: true });
    }
  }
  const db = new DatabaseSync(store.dbPath);
  db.exec(SQL_SCHEMA);
  migrateSchema(db);
  db.exec(SQL_VIEWS);
  return db;
}

function ingestEventIntoDb(db, ev, sourceName) {
  if (!ev || !ev.kind) return;
  if (ev.kind === "session_start") {
    db.prepare(`
      INSERT INTO sessions (
        session_id, started_at, project, repo_root, is_git, harness, skill_version,
        driver_provider, driver_model, driver_effort,
        worker_provider, worker_model, worker_effort, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        started_at = COALESCE(sessions.started_at, excluded.started_at),
        project = COALESCE(excluded.project, sessions.project),
        repo_root = COALESCE(excluded.repo_root, sessions.repo_root),
        harness = COALESCE(excluded.harness, sessions.harness),
        skill_version = COALESCE(excluded.skill_version, sessions.skill_version),
        driver_provider = COALESCE(excluded.driver_provider, sessions.driver_provider),
        driver_model = COALESCE(excluded.driver_model, sessions.driver_model),
        driver_effort = COALESCE(excluded.driver_effort, sessions.driver_effort),
        worker_provider = COALESCE(excluded.worker_provider, sessions.worker_provider),
        worker_model = COALESCE(excluded.worker_model, sessions.worker_model),
        worker_effort = COALESCE(excluded.worker_effort, sessions.worker_effort)
    `).run(
      ev.session_id,
      ev.timestamp || null,
      ev.project || null,
      ev.repo_root || null,
      boolToInt(ev.is_git),
      ev.harness || null,
      ev.skill_version || null,
      ev.driver_provider || null,
      ev.driver_model || null,
      ev.driver_effort || null,
      ev.worker_provider || null,
      ev.worker_model || null,
      ev.worker_effort || null,
      ev.note || null,
    );
  } else if (ev.kind === "session_end") {
    db.prepare(`
      INSERT INTO sessions (session_id, ended_at, duration_ms, project, end_reason, tasks_count, note)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        ended_at = excluded.ended_at,
        duration_ms = COALESCE(excluded.duration_ms, sessions.duration_ms),
        end_reason = excluded.end_reason,
        tasks_count = COALESCE(excluded.tasks_count, sessions.tasks_count),
        note = COALESCE(excluded.note, sessions.note)
    `).run(
      ev.session_id,
      ev.timestamp || null,
      ev.duration_ms ?? null,
      ev.project || null,
      ev.reason || null,
      ev.tasks_count ?? null,
      ev.note || null,
    );
  } else if (ev.kind === "task") {
    db.prepare(`
      INSERT OR IGNORE INTO tasks (
        event_id, timestamp, started_at, session_id, run_id, project, repo_root, skill_version,
        mode, task_kind, outcome,
        driver_provider, driver_model, driver_effort,
        worker_provider, worker_model, worker_effort,
        routing_reason, strikes_write, step0_stops,
        oracle_passed, oracle_tampered, allowlist_violations, index_mutated,
        forbidden_hits, unresolved_doubts, duration_ms, tool_elapsed_ms,
        files_changed, new_files, lines_added, lines_removed,
        driver_turns, worker_turns,
        driver_input_tokens, driver_cached_tokens, driver_output_tokens,
        worker_input_tokens, worker_cached_tokens, worker_output_tokens,
        estimated_cost_usd, tags_json, note, source_file, base_sha, rework_within_14d,
        gate_status, gate_failures, gate_override_reason
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?
      )
    `).run(
      ev.event_id,
      ev.timestamp,
      ev.started_at || null,
      ev.session_id || null,
      ev.run_id || null,
      ev.project || null,
      ev.repo_root || null,
      ev.skill_version || null,
      ev.mode || "inline",
      ev.task_kind || "other",
      ev.outcome || "accepted",
      ev.driver_provider || null,
      ev.driver_model || null,
      ev.driver_effort || null,
      ev.worker_provider || null,
      ev.worker_model || null,
      ev.worker_effort || null,
      ev.routing_reason || null,
      ev.strikes_write ?? 0,
      ev.step0_stops ?? 0,
      boolToInt(ev.oracle_passed),
      boolToInt(ev.oracle_tampered) ?? 0,
      ev.allowlist_violations ?? 0,
      boolToInt(ev.index_mutated) ?? 0,
      ev.forbidden_hits ?? 0,
      boolToInt(ev.unresolved_doubts) ?? 0,
      ev.duration_ms ?? null,
      ev.tool_elapsed_ms ?? null,
      ev.files_changed ?? null,
      ev.new_files ?? null,
      ev.lines_added ?? null,
      ev.lines_removed ?? null,
      ev.driver_turns ?? null,
      ev.worker_turns ?? null,
      ev.driver_input_tokens ?? null,
      ev.driver_cached_tokens ?? null,
      ev.driver_output_tokens ?? null,
      ev.worker_input_tokens ?? null,
      ev.worker_cached_tokens ?? null,
      ev.worker_output_tokens ?? null,
      ev.estimated_cost_usd ?? null,
      JSON.stringify(ev.tags || []),
      ev.note || null,
      sourceName,
      ev.base_sha || null,
      boolToInt(ev.rework_within_14d),
      ev.gate_status || null,
      ev.gate_failures || null,
      ev.gate_override_reason || null,
    );
  } else if (ev.kind === "llm_turn") {
    db.prepare(`
      INSERT INTO llm_turns (
        turn_id, timestamp, harness, session_id, project, cwd,
        model, requested_model, advisor_model, effort, is_sidechain, stop_reason,
        input_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_5m_tokens, cache_write_1h_tokens,
        output_tokens, thinking_tokens, thinking_chars, total_tokens,
        context_window, tool_calls_count, bench_tool_calls, tool_names_json,
        is_bench_overhead, matched_run_id, role_in_run,
        estimated_cost_usd, cost_source, source_file,
        origin, bench_call_kind, rate_limit_primary_pct, rate_limit_secondary_pct, quota_feu,
        rate_limit_primary_resets_at, rate_limit_secondary_resets_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?
      )
      ON CONFLICT(turn_id) DO UPDATE SET
        project = COALESCE(excluded.project, llm_turns.project),
        matched_run_id = COALESCE(excluded.matched_run_id, llm_turns.matched_run_id),
        role_in_run = COALESCE(excluded.role_in_run, llm_turns.role_in_run),
        estimated_cost_usd = COALESCE(excluded.estimated_cost_usd, llm_turns.estimated_cost_usd),
        cost_source = COALESCE(excluded.cost_source, llm_turns.cost_source),
        origin = COALESCE(excluded.origin, llm_turns.origin),
        bench_call_kind = COALESCE(excluded.bench_call_kind, llm_turns.bench_call_kind),
        rate_limit_primary_pct = COALESCE(excluded.rate_limit_primary_pct, llm_turns.rate_limit_primary_pct),
        rate_limit_secondary_pct = COALESCE(excluded.rate_limit_secondary_pct, llm_turns.rate_limit_secondary_pct),
        quota_feu = COALESCE(excluded.quota_feu, llm_turns.quota_feu)
    `).run(
      ev.turn_id,
      ev.timestamp,
      ev.harness,
      ev.session_id || null,
      ev.project || null,
      ev.cwd || null,
      ev.model || null,
      ev.requested_model || null,
      ev.advisor_model || null,
      ev.effort || null,
      boolToInt(ev.is_sidechain) ?? 0,
      ev.stop_reason || null,
      ev.input_tokens ?? 0,
      ev.cache_read_tokens ?? 0,
      ev.cache_write_tokens ?? 0,
      ev.cache_write_5m_tokens ?? 0,
      ev.cache_write_1h_tokens ?? 0,
      ev.output_tokens ?? 0,
      ev.thinking_tokens ?? 0,
      ev.thinking_chars ?? 0,
      ev.total_tokens ?? 0,
      ev.context_window ?? null,
      ev.tool_calls_count ?? 0,
      ev.bench_tool_calls ?? 0,
      JSON.stringify(ev.tool_names || []),
      boolToInt(ev.is_bench_overhead) ?? 0,
      ev.matched_run_id || null,
      ev.role_in_run || null,
      ev.estimated_cost_usd ?? null,
      ev.cost_source || null,
      sourceName,
      ev.origin || null,
      ev.bench_call_kind || null,
      ev.rate_limit_primary_pct ?? null,
      ev.rate_limit_secondary_pct ?? null,
      ev.quota_feu ?? null,
      ev.rate_limit_primary_resets_at ?? null,
      ev.rate_limit_secondary_resets_at ?? null,
    );
  } else if (ev.kind === "annotation") {
    const p = ev.patch || {};
    db.prepare(`
      INSERT OR IGNORE INTO annotations (
        event_id, timestamp, target_event_id, target_run_id,
        regression, quality,
        driver_input_tokens, driver_cached_tokens, driver_output_tokens,
        worker_input_tokens, worker_cached_tokens, worker_output_tokens,
        estimated_cost_usd, tags_json, note, patch_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ev.event_id,
      ev.timestamp,
      ev.target_event_id || null,
      ev.target_run_id || null,
      boolToInt(p.regression),
      p.quality ?? null,
      p.driver_input_tokens ?? null,
      p.driver_cached_tokens ?? null,
      p.driver_output_tokens ?? null,
      p.worker_input_tokens ?? null,
      p.worker_cached_tokens ?? null,
      p.worker_output_tokens ?? null,
      p.estimated_cost_usd ?? null,
      p.tags ? JSON.stringify(p.tags) : null,
      p.note || null,
      JSON.stringify(p),
    );
    if (p.rework_within_14d !== undefined && p.rework_within_14d !== null) {
      if (ev.target_run_id) {
        db.prepare("UPDATE tasks SET rework_within_14d = ? WHERE run_id = ?").run(boolToInt(p.rework_within_14d), ev.target_run_id);
      } else if (ev.target_event_id) {
        db.prepare("UPDATE tasks SET rework_within_14d = ? WHERE event_id = ?").run(boolToInt(p.rework_within_14d), ev.target_event_id);
      }
    }
    if (p.oracle_passed !== undefined && p.oracle_passed !== null) {
      if (ev.target_run_id) {
        db.prepare("UPDATE tasks SET oracle_passed = ? WHERE run_id = ?").run(boolToInt(p.oracle_passed), ev.target_run_id);
      } else if (ev.target_event_id) {
        db.prepare("UPDATE tasks SET oracle_passed = ? WHERE event_id = ?").run(boolToInt(p.oracle_passed), ev.target_event_id);
      }
    }
  } else if (ev.kind === "lesson") {
    const existing = db.prepare("SELECT evidence_runs_json FROM lessons WHERE lesson_id = ?").get(ev.lesson_id);
    const mergedRuns = new Set(existing ? JSON.parse(existing.evidence_runs_json || "[]") : []);
    for (const r of ev.evidence_runs || []) if (r) mergedRuns.add(r);
    db.prepare(`
      INSERT INTO lessons (
        lesson_id, project, rule, evidence_runs_json, check_cmd, dep_spec, status, created_at, updated_at, retired_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lesson_id) DO UPDATE SET
        rule = excluded.rule,
        evidence_runs_json = excluded.evidence_runs_json,
        check_cmd = COALESCE(excluded.check_cmd, lessons.check_cmd),
        dep_spec = COALESCE(excluded.dep_spec, lessons.dep_spec),
        status = excluded.status,
        updated_at = excluded.updated_at,
        retired_reason = excluded.retired_reason
    `).run(
      ev.lesson_id,
      ev.project || "global",
      ev.rule,
      JSON.stringify([...mergedRuns]),
      ev.check_cmd || null,
      ev.dep_spec || null,
      ev.status || "active",
      ev.created_at || ev.timestamp,
      ev.timestamp,
      ev.retired_reason || null,
    );
  } else if (ev.kind === "lesson_retire") {
    db.prepare("UPDATE lessons SET status = 'retired', updated_at = ?, retired_reason = ? WHERE lesson_id = ?").run(
      ev.timestamp,
      ev.reason || null,
      ev.lesson_id,
    );
  } else if (ev.kind === "replay_run") {
    db.prepare(`
      INSERT OR IGNORE INTO replay_runs (
        event_id, timestamp, replay_set, task_id, variant, run_id, passed, driver_tokens, worker_tokens, duration_ms, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ev.event_id,
      ev.timestamp,
      ev.replay_set,
      ev.task_id,
      ev.variant,
      ev.run_id || null,
      boolToInt(ev.passed) ?? 0,
      ev.driver_tokens ?? null,
      ev.worker_tokens ?? null,
      ev.duration_ms ?? null,
      ev.note || null,
    );
  }
}

const turnSignature = (t) =>
  [t.harness, t.timestamp, t.input_tokens || 0, t.cache_read_tokens || 0, t.cache_write_tokens || 0, t.output_tokens || 0].join("|");

const isApiCall = (t) =>
  t.model !== "<synthetic>" && (t.input_tokens || 0) + (t.cache_read_tokens || 0) + (t.cache_write_tokens || 0) + (t.output_tokens || 0) > 0;

// Resumed sessions copy earlier responses, some events carry no usage, and rows harvested before a
// rate existed have no price. Fix them in the derived database so every report and view agrees.
function normalizeTurns(db, store) {
  db.exec(`
    DELETE FROM llm_turns WHERE model = '<synthetic>' OR input_tokens + cache_read_tokens + cache_write_tokens + output_tokens = 0;
    DELETE FROM llm_turns WHERE rowid IN (SELECT rowid FROM (SELECT rowid, ROW_NUMBER() OVER (
      PARTITION BY harness, timestamp, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens
      ORDER BY matched_run_id IS NULL, rowid) AS n FROM llm_turns) WHERE n > 1);
  `);
  const { models, quota_weights } = loadRatesConfig(store);
  const update = db.prepare("UPDATE llm_turns SET estimated_cost_usd = ?, cost_source = ?, quota_feu = ? WHERE turn_id = ?");
  db.exec("BEGIN");
  for (const t of db.prepare("SELECT * FROM llm_turns WHERE estimated_cost_usd IS NULL OR quota_feu IS NULL").all()) {
    const priced = t.estimated_cost_usd == null ? estimateTurnCostUsd(t, models) : { cost: t.estimated_cost_usd, source: t.cost_source };
    const feu = t.quota_feu ?? computeQuotaFeuProxy(t, quota_weights);
    if (priced.cost !== t.estimated_cost_usd || feu !== t.quota_feu) update.run(priced.cost, priced.source, feu, t.turn_id);
  }
  db.exec("COMMIT");
}

function syncDatabase(store, { rebuild = false } = {}) {
  const db = openDb(store, { rebuild });
  const shards = listShardFiles(store);
  const corrupt = [];
  let filesScanned = 0;
  let linesIngested = 0;

  const getState = db.prepare("SELECT size_bytes, mtime_ms, line_count FROM _ingest_state WHERE file_path = ?");
  const putState = db.prepare(`
    INSERT INTO _ingest_state (file_path, size_bytes, mtime_ms, line_count)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      line_count = excluded.line_count
  `);

  db.exec("BEGIN");
  try {
    for (const filePath of shards) {
      const st = statSync(filePath);
      const relKey = path.relative(store.dir, filePath).replace(/\\/g, "/");
      const prev = getState.get(relKey);
      if (!rebuild && prev && prev.size_bytes === st.size && prev.mtime_ms === st.mtimeMs) {
        continue;
      }
      filesScanned++;
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
      const startIdx = !rebuild && prev && st.size >= prev.size_bytes ? Math.max(0, prev.line_count - 1) : 0;
      let nonEmptyCount = startIdx;
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          ingestEventIntoDb(db, ev, relKey);
          linesIngested++;
        } catch (err) {
          corrupt.push({ file: relKey, line: i + 1, error: err.message });
        }
        nonEmptyCount = i + 1;
      }
      putState.run(relKey, st.size, st.mtimeMs, nonEmptyCount);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    db.close();
    throw err;
  }
  normalizeTurns(db, store);
  return { db, filesScanned, linesIngested, corrupt, shardCount: shards.length };
}

// --- Parsing & Helpers ---

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { positionals, flags };
}

/** Parse compact "provider/model@effort" into { provider, model, effort } */
function parseTargetSpec(spec) {
  if (!spec || typeof spec !== "string") return {};
  let s = spec.trim();
  let effort = null;
  const at = s.lastIndexOf("@");
  if (at !== -1) {
    effort = s.slice(at + 1).trim() || null;
    s = s.slice(0, at);
  }
  let provider = null;
  let model = s.trim() || null;
  const slash = s.indexOf("/");
  if (slash !== -1) {
    provider = s.slice(0, slash).trim() || null;
    model = s.slice(slash + 1).trim() || null;
  }
  return { provider, model, effort };
}

function parseCsv(val) {
  if (!val || val === true || val === "none") return [];
  return String(val)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOptionalInt(val) {
  if (val === undefined || val === null || val === "" || val === true) return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function parseOptionalFloat(val) {
  if (val === undefined || val === null || val === "" || val === true) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseOptionalBool(val) {
  if (val === undefined || val === null || val === "") return null;
  if (val === true || val === "true" || val === "1" || val === "yes") return true;
  if (val === false || val === "false" || val === "0" || val === "no") return false;
  return null;
}

function normRelPath(p, repoRoot, cwd) {
  const trimmed = p.trim();
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed);
  return path.relative(repoRoot, abs).replace(/\\/g, "/").replace(/^\.\//, "");
}

function cmpKey(relPath) {
  const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return IS_WINDOWS ? clean.toLowerCase() : clean;
}

// Glob tokens: `**/` any directories, `**` anything, `*` within one segment, `?` one character.
function globToRe(glob) {
  const src = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*|\?/g, (t) => (t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : t === "*" ? "[^/]*" : "[^/]"));
  return new RegExp(`^${src}$`);
}

function matchesAllowlist(relPath, allowlist) {
  const key = cmpKey(relPath);
  for (const entry of allowlist) {
    const a = cmpKey(entry);
    if (a.endsWith("/")) {
      if (key.startsWith(a)) return true;
    } else if (/[*?]/.test(a)) {
      if (globToRe(a).test(key)) return true;
    } else if (key === a) {
      return true;
    }
  }
  return false;
}

function git(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || "",
    stderr: res.stderr || (res.error ? String(res.error.message) : ""),
  };
}

function getRepoContext(cwd) {
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  if (top.status !== 0 || !top.stdout.trim()) {
    return { isGit: false, repoRoot: path.resolve(cwd), project: path.basename(path.resolve(cwd)) };
  }
  const repoRoot = path.resolve(top.stdout.trim());
  return { isGit: true, repoRoot, project: path.basename(repoRoot) };
}

function hashFile(absPath) {
  if (!existsSync(absPath)) return null;
  const st = statSync(absPath);
  if (!st.isFile()) return null;
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function countTextLines(absPath) {
  if (!existsSync(absPath)) return 0;
  const st = statSync(absPath);
  if (!st.isFile() || st.size === 0 || st.size > 2 * 1024 * 1024) return 0;
  const buf = readFileSync(absPath);
  if (buf.includes(0)) return 0;
  return buf.toString("utf8").split(/\r?\n/).length;
}

function parsePorcelainZ(stdout) {
  const tracked = {};
  const untracked = [];
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3).replace(/\\/g, "/");
    if (xy === "??") untracked.push(filePath);
    else {
      tracked[filePath] = xy;
      if (xy.includes("R") || xy.includes("C")) i++;
    }
  }
  return { tracked, untracked };
}

function parseIndexRawZ(stdout) {
  const map = {};
  const parts = stdout.split("\0");
  let i = 0;
  while (i < parts.length) {
    const meta = parts[i];
    if (!meta || !meta.startsWith(":")) {
      i++;
      continue;
    }
    const statusField = meta.trim().split(/\s+/).pop() || "";
    const p1 = (parts[i + 1] || "").replace(/\\/g, "/");
    if (statusField.startsWith("R") || statusField.startsWith("C")) {
      const p2 = (parts[i + 2] || "").replace(/\\/g, "/");
      map[p2 || p1] = `${meta}|${p1}->${p2}`;
      i += 3;
    } else {
      map[p1] = meta;
      i += 2;
    }
  }
  return map;
}

function parseNumstatZ(stdout) {
  const files = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  const parts = stdout.split("\0");
  let i = 0;
  while (i < parts.length) {
    const part = parts[i];
    if (!part) {
      i++;
      continue;
    }
    const fields = part.split("\t");
    if (fields.length < 3) {
      i++;
      continue;
    }
    const add = fields[0] === "-" ? 0 : Number(fields[0]) || 0;
    const rem = fields[1] === "-" ? 0 : Number(fields[1]) || 0;
    let filePath = fields.slice(2).join("\t");
    if (filePath === "") {
      filePath = (parts[i + 2] || parts[i + 1] || "").replace(/\\/g, "/");
      i += 3;
    } else {
      filePath = filePath.replace(/\\/g, "/");
      i += 1;
    }
    linesAdded += add;
    linesRemoved += rem;
    files.push({ path: filePath, added: add, removed: rem });
  }
  return { files, linesAdded, linesRemoved };
}

function scanDiffForForbidden(diffText) {
  const hits = [];
  let currentFile = "";
  let lineNum = 0;
  let prevBody = "";
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).replace(/\\/g, "/");
      prevBody = "";
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      lineNum = Number(hunk[1]) - 1;
      prevBody = "";
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      lineNum++;
      const body = line.slice(1);
      for (const rule of forbiddenRuleHits(currentFile, body, prevBody)) {
        hits.push({ file: currentFile, line: lineNum, rule, snippet: body.trim().slice(0, 100) });
      }
      prevBody = body;
    }
  }
  return hits;
}

function scanFileForForbidden(relPath, absPath) {
  if (!existsSync(absPath)) return [];
  const st = statSync(absPath);
  if (!st.isFile() || st.size > 1024 * 1024) return [];
  const buf = readFileSync(absPath);
  if (buf.includes(0)) return [];
  const hits = [];
  const lines = buf.toString("utf8").split(/\r?\n/);
  const file = relPath.replace(/\\/g, "/");
  for (let i = 0; i < lines.length; i++) {
    for (const rule of forbiddenRuleHits(file, lines[i], i > 0 ? lines[i - 1] : "")) {
      hits.push({ file: relPath, line: i + 1, rule, snippet: lines[i].trim().slice(0, 100) });
    }
  }
  return hits;
}

// --- 3-Harness Out-of-Band Usage Harvesters ---

function walkJsonlFiles(roots, filenameMatch = (name) => name.endsWith(".jsonl"), maxDepth = 6) {
  const found = [];
  function walk(dir, depth) {
    if (depth > maxDepth || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (filenameMatch(e.name, full)) found.push(full);
    }
  }
  for (const r of roots) walk(r, 0);
  return found;
}

function projectFromCwd(cwd) {
  if (!cwd) return null;
  const norm = String(cwd).replace(/[\\/]+$/, "");
  return path.basename(norm) || null;
}

function parseClaudeFile(filePath, sinceMs) {
  const fullText = readFileSync(filePath, "utf8");
  const lines = fullText.split(/\r?\n/);
  const headerRunId = findWorkerRunHeader(lines);
  const byMsgId = new Map();
  let fallbackSession = path.basename(filePath, ".jsonl");
  let fallbackCwd = null;
  const origin =
    /<t3_code_instructions>|t3-code|[\\/]\.t3[\\/]scratch/i.test(fullText)
      ? "t3_code"
      : /<relay from=/i.test(fullText)
        ? "claude_swarm"
        : "claude_code";

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    if (!raw || !raw.includes('"usage"')) {
      if (!fallbackCwd && raw && raw.includes('"cwd"')) {
        try {
          const o = JSON.parse(raw);
          if (o.cwd) fallbackCwd = o.cwd;
          if (o.sessionId) fallbackSession = o.sessionId;
        } catch {}
      }
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (obj.cwd) fallbackCwd = obj.cwd;
    if (obj.sessionId) fallbackSession = obj.sessionId;
    if (obj.type !== "assistant" || !obj.message || !obj.message.usage) continue;

    const ts = obj.timestamp || null;
    if (!ts) continue;
    if (sinceMs != null && Date.parse(ts) < sinceMs) continue;

    const msg = obj.message;
    const u = msg.usage;
    const msgKey = msg.id || obj.requestId || obj.uuid || `line_${idx}`;

    const content = Array.isArray(msg.content) ? msg.content : [];
    const toolNames = [];
    let benchToolCalls = 0;
    let benchKind = null;
    let explicitRunId = null;
    for (const block of content) {
      if (block && block.type === "tool_use") {
        toolNames.push(block.name || "unknown");
        const inputStr = JSON.stringify(block.input || "");
        const k = classifyBenchCall(inputStr);
        if (k) {
          benchToolCalls++;
          benchKind = benchKind === "telemetry" || k === "telemetry" ? "telemetry" : "gate";
        }
        if (!explicitRunId) explicitRunId = extractExplicitRunId(inputStr);
      }
    }

    const inputTok = u.input_tokens || 0;
    const cacheRead = u.cache_read_input_tokens || 0;
    const cacheWrite = u.cache_creation_input_tokens || 0;
    const cw5m = u.cache_creation?.ephemeral_5m_input_tokens || 0;
    const cw1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
    const outputTok = u.output_tokens || 0;
    const thinkTok = u.output_tokens_details?.thinking_tokens || 0;
    const totalTok = inputTok + cacheRead + cacheWrite + outputTok;

    const prev = byMsgId.get(msgKey);
    if (!prev || totalTok >= prev.total_tokens) {
      const mergedTools = prev ? [...new Set([...prev.tool_names, ...toolNames])] : toolNames;
      const mergedBench = Math.max(prev?.bench_tool_calls || 0, benchToolCalls);
      const mergedKind = prev?.bench_call_kind || benchKind || null;
      const cwd = obj.cwd || fallbackCwd;
      const isBench = mergedBench > 0 && mergedBench === mergedTools.length;
      byMsgId.set(msgKey, {
        kind: "llm_turn",
        turn_id: `trn_cl_${sha1Hex(`${fallbackSession}|${msgKey}`)}`,
        timestamp: ts,
        harness: "claude",
        origin,
        session_id: obj.sessionId || fallbackSession,
        project: projectFromCwd(cwd),
        cwd,
        model: msg.model || obj.requestedModel || null,
        requested_model: obj.requestedModel || null,
        advisor_model: obj.advisorModel || null,
        effort: null,
        is_sidechain: Boolean(obj.isSidechain),
        stop_reason: msg.stop_reason || null,
        input_tokens: inputTok,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        cache_write_5m_tokens: cw5m,
        cache_write_1h_tokens: cw1h,
        output_tokens: outputTok,
        thinking_tokens: thinkTok,
        thinking_chars: 0,
        total_tokens: totalTok,
        context_window: null,
        tool_calls_count: mergedTools.length,
        bench_tool_calls: mergedBench,
        tool_names: mergedTools,
        is_bench_overhead: isBench,
        bench_call_kind: isBench ? mergedKind || "telemetry" : null,
        explicit_run_id: prev?.explicit_run_id || explicitRunId || null,
      header_run_id: headerRunId,
      });
    }
  }
  return [...byMsgId.values()];
}

function parseCodexFile(filePath, sinceMs) {
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const headerRunId = findWorkerRunHeader(lines);
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = null;
  let model = null;
  let effort = null;
  let originator = null;
  let metaSource = "";
  let pendingTools = [];
  let pendingBench = 0;
  let pendingBenchKind = null;
  let pendingRunId = null;
  let prevTotalSum = 0;
  let prevCum = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, total: 0 };
  const turns = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    if (!raw) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }

    if (obj.type === "session_meta" && obj.payload) {
      if (obj.payload.session_id || obj.payload.id) sessionId = obj.payload.session_id || obj.payload.id;
      if (obj.payload.cwd) cwd = obj.payload.cwd;
      if (obj.payload.originator) originator = String(obj.payload.originator);
      if (obj.payload.source) {
        metaSource = typeof obj.payload.source === "string" ? obj.payload.source : JSON.stringify(obj.payload.source);
      }
      if (obj.payload.base_instructions?.provenance?.model) model = obj.payload.base_instructions.provenance.model;
      continue;
    }
    if (obj.type === "turn_context" && obj.payload) {
      if (obj.payload.model) model = obj.payload.model;
      if (obj.payload.cwd) cwd = obj.payload.cwd;
      if (obj.payload.effort || obj.payload.reasoning_effort) effort = obj.payload.effort || obj.payload.reasoning_effort;
      continue;
    }
    if (obj.type === "event_msg" && obj.payload?.type === "thread_settings_applied") {
      const tsSettings = obj.payload.thread_settings || {};
      if (tsSettings.model) model = tsSettings.model;
      if (tsSettings.reasoning_effort) effort = tsSettings.reasoning_effort;
      if (tsSettings.cwd) cwd = tsSettings.cwd;
      continue;
    }
    if (obj.type === "response_item" && obj.payload) {
      const p = obj.payload;
      if (p.type === "function_call" || p.type === "custom_tool_call") {
        pendingTools.push(p.name || p.type);
        const argStr = String(p.arguments || p.input || "");
        const k = classifyBenchCall(argStr);
        if (k) {
          pendingBench++;
          pendingBenchKind = pendingBenchKind === "telemetry" || k === "telemetry" ? "telemetry" : "gate";
        }
        if (!pendingRunId) pendingRunId = extractExplicitRunId(argStr);
      }
      continue;
    }
    if (obj.type === "event_msg" && obj.payload?.type === "token_count" && obj.payload.info) {
      const info = obj.payload.info;
      const last = info.last_token_usage || null;
      const tot = info.total_token_usage || null;
      const currentTotal = tot?.total_tokens ?? 0;
      // cumulative totals grow on every model call, so an unchanged total is a repeat of the last event
      if (tot && currentTotal === prevTotalSum && (currentTotal > 0 || !last?.total_tokens)) continue;

      let rawInput = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      let outputTok = 0;
      let thinkTok = 0;
      let totalTok = 0;

      if (last) {
        rawInput = last.input_tokens || 0;
        cacheRead = last.cached_input_tokens || 0;
        cacheWrite = last.cache_write_input_tokens || 0;
        outputTok = last.output_tokens || 0;
        thinkTok = last.reasoning_output_tokens || 0;
        totalTok = last.total_tokens || Math.max(0, rawInput - cacheRead) + cacheRead + cacheWrite + outputTok;
      } else if (tot) {
        // Difference cumulative-only counters rather than logging running totals as a single turn
        rawInput = Math.max(0, (tot.input_tokens || 0) - prevCum.input);
        cacheRead = Math.max(0, (tot.cached_input_tokens || 0) - prevCum.cacheRead);
        cacheWrite = Math.max(0, (tot.cache_write_input_tokens || 0) - prevCum.cacheWrite);
        outputTok = Math.max(0, (tot.output_tokens || 0) - prevCum.output);
        thinkTok = Math.max(0, (tot.reasoning_output_tokens || 0) - prevCum.thinking);
        totalTok = Math.max(0, currentTotal - prevCum.total);
      } else {
        continue;
      }

      if (tot && currentTotal > prevTotalSum) {
        prevTotalSum = currentTotal;
        prevCum = {
          input: tot.input_tokens || prevCum.input,
          cacheRead: tot.cached_input_tokens || prevCum.cacheRead,
          cacheWrite: tot.cache_write_input_tokens || prevCum.cacheWrite,
          output: tot.output_tokens || prevCum.output,
          thinking: tot.reasoning_output_tokens || prevCum.thinking,
          total: currentTotal,
        };
      }

      // Filter synthetic Codex Desktop Claude-mirror rollouts (originator=Codex Desktop, empty model, zero token components)
      if (originator === "Codex Desktop" && !model && rawInput === 0 && cacheRead === 0 && outputTok === 0) {
        pendingTools = [];
        pendingBench = 0;
        pendingBenchKind = null;
        pendingRunId = null;
        continue;
      }

      // OpenAI/Codex input_tokens is inclusive of cached_input_tokens; normalize to uncached input
      const inputTok = Math.max(0, rawInput - cacheRead);
      if (totalTok === 0) continue;

      const ts = obj.timestamp || null;
      if (!ts) continue;
      if (sinceMs != null && Date.parse(ts) < sinceMs) {
        pendingTools = [];
        pendingBench = 0;
        pendingBenchKind = null;
        pendingRunId = null;
        continue;
      }

      const rl = obj.payload.rate_limits || {};
      const rlPrimary = typeof rl.primary?.used_percent === "number" ? rl.primary.used_percent : null;
      const rlSecondary = typeof rl.secondary?.used_percent === "number" ? rl.secondary.used_percent : null;
      const origin =
        /subagent|t3/i.test(metaSource) || (cwd && /[\\/]\.t3[\\/]scratch/i.test(cwd)) ? "t3_code" : "codex_cli";
      const isBench = pendingBench > 0 && pendingBench === pendingTools.length;
      const ordinal = obj.ordinal ?? idx;
      turns.push({
        kind: "llm_turn",
        turn_id: `trn_cx_${sha1Hex(`${sessionId}|${ordinal}|${ts}`)}`,
        timestamp: ts,
        harness: "codex",
        origin,
        session_id: sessionId,
        project: projectFromCwd(cwd),
        cwd,
        model,
        requested_model: model,
        advisor_model: null,
        effort,
        is_sidechain: false,
        stop_reason: null,
        input_tokens: inputTok,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        cache_write_5m_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: outputTok,
        thinking_tokens: thinkTok,
        thinking_chars: 0,
        total_tokens: totalTok,
        context_window: info.model_context_window ?? null,
        tool_calls_count: pendingTools.length,
        bench_tool_calls: pendingBench,
        tool_names: [...new Set(pendingTools)],
        is_bench_overhead: isBench,
        bench_call_kind: isBench ? pendingBenchKind || "telemetry" : null,
        rate_limit_primary_pct: rlPrimary,
        rate_limit_secondary_pct: rlSecondary,
        rate_limit_primary_resets_at: rl.primary?.resets_at ?? null,
        rate_limit_secondary_resets_at: rl.secondary?.resets_at ?? null,
        explicit_run_id: pendingRunId || null,
      header_run_id: headerRunId,
      });
      pendingTools = [];
      pendingBench = 0;
      pendingBenchKind = null;
      pendingRunId = null;
    }
  }
  return turns;
}

function splitModelEffortSuffix(modelStr) {
  if (!modelStr) return { model: null, effort: null };
  const m = /^(.*?)-(xhigh|high|medium|low|max|ultra)$/.exec(modelStr);
  if (m) return { model: m[1], effort: m[2] };
  return { model: modelStr, effort: null };
}

const AGY_PATH_KEYS = new Set([
  "Path",
  "path",
  "file_path",
  "target_file",
  "cwd",
  "Cwd",
  "CommandLine",
  "command",
  "SearchPath",
  "DirectoryPath",
  "AbsolutePath",
]);

function extractCandidatePathsFromArgs(args) {
  if (!args || typeof args !== "object") return [];
  const candidates = [];
  for (const [key, val] of Object.entries(args)) {
    if (!AGY_PATH_KEYS.has(key) || typeof val !== "string" || !val) continue;
    // Match Windows drive paths (e.g. D:\06-ABR\Probar\src\a.cpp or D:/06-ABR/Probar)
    const reWin = /[A-Za-z]:[\\/][^\s"'`<>|;,)\]]+/g;
    let m;
    while ((m = reWin.exec(val)) !== null) {
      candidates.push(m[0].replace(/[.,;:]+$/, ""));
    }
    // Also support direct POSIX absolute paths in path-only keys
    if (key !== "CommandLine" && key !== "command" && val.startsWith("/")) {
      candidates.push(val);
    }
  }
  return candidates;
}

function resolveProjectFromPath(rawPath, knownRepoRoots = [], gitRootCache = new Map()) {
  if (!rawPath) return null;
  const cleaned = rawPath.replace(/\\\\/g, "\\").replace(/\\/g, "/");
  const cmp = cleaned.toLowerCase();
  // 1. Canonical match against known repo_roots from tasks/sessions (longest prefix first)
  for (const root of knownRepoRoots) {
    const rNorm = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const rCmp = rNorm.toLowerCase();
    if (cmp === rCmp || cmp.startsWith(rCmp + "/")) {
      return path.basename(rNorm);
    }
  }
  // Ignore internal tool/appdata/temp paths when falling back to heuristics
  if (/\/\.t3\/userdata\/|\/AppData\/Roaming\/skillshare\/|\/AppData\/Local\/Temp\/|\/\.gemini\//i.test(cleaned)) {
    return null;
  }
  // 2. Cached upward .git root discovery when path exists locally
  try {
    const abs = path.resolve(rawPath);
    const dir = existsSync(abs) ? (statSync(abs).isDirectory() ? abs : path.dirname(abs)) : path.dirname(abs);
    if (existsSync(dir)) {
      if (gitRootCache.has(dir)) {
        const cached = gitRootCache.get(dir);
        if (cached) return path.basename(cached);
      } else {
        const root = findGitRootUpward(dir);
        gitRootCache.set(dir, root);
        if (root) return path.basename(root);
      }
    }
  } catch {}
  // 3. Fallback container directory heuristics (never arbitrary text tokens!)
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const containerIdx = parts.findIndex((seg) => /^(dev|projects|repos|work|scratch|06-abr)$/i.test(seg));
    if (containerIdx !== -1 && parts[containerIdx + 1]) {
      const next = parts[containerIdx + 1];
      if (!/^(dev|projects|repos|work|scratch)$/i.test(next)) return next;
      if (parts[containerIdx + 2]) return parts[containerIdx + 2];
    }
  }
  return null;
}

function inferProjectFromAgyToolCalls(toolCalls, knownRepoRoots = [], gitRootCache = new Map()) {
  if (!Array.isArray(toolCalls)) return null;
  for (const tc of toolCalls) {
    const args = tc?.args || tc?.arguments;
    if (!args || typeof args !== "object") continue;
    for (const p of extractCandidatePathsFromArgs(args)) {
      const proj = resolveProjectFromPath(p, knownRepoRoots, gitRootCache);
      if (proj) return proj;
    }
  }
  return null;
}

function parseAntigravityFile(filePath, sinceMs, { knownRepoRoots = [], gitRootCache = new Map() } = {}) {
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const headerRunId = findWorkerRunHeader(lines);
  const norm = filePath.replace(/\\/g, "/");
  const mConv = /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i.exec(norm);
  const sessionId = mConv ? mConv[1] : path.basename(path.dirname(filePath));
  const origin = /\/\.t3\/userdata\/providers\/antigravity\//i.test(norm) ? "t3_code" : "antigravity";
  let inferredProject = null;
  const turns = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    if (!raw || !raw.includes('"PLANNER_RESPONSE"')) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (obj.type !== "PLANNER_RESPONSE" || (obj.status && obj.status !== "DONE")) continue;
    const ts = obj.created_at || obj.timestamp || null;
    if (!ts) continue;
    if (sinceMs != null && Date.parse(ts) < sinceMs) continue;

    const inputTok = obj.input_tokens || 0;
    const cacheRead = obj.cache_read_tokens || 0;
    const outputTok = obj.output_tokens || 0;
    const totalTok = inputTok + cacheRead + outputTok;
    if (totalTok === 0) continue;

    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const toolNames = [];
    let benchToolCalls = 0;
    let benchKind = null;
    let explicitRunId = null;
    for (const tc of toolCalls) {
      const name = tc?.name || tc?.tool || "unknown";
      toolNames.push(name);
      const tcStr = JSON.stringify(tc || "");
      const k = classifyBenchCall(tcStr);
      if (k) {
        benchToolCalls++;
        benchKind = benchKind === "telemetry" || k === "telemetry" ? "telemetry" : "gate";
      }
      if (!explicitRunId) explicitRunId = extractExplicitRunId(tcStr);
    }
    const turnProj = inferProjectFromAgyToolCalls(toolCalls, knownRepoRoots, gitRootCache);
    if (turnProj && !inferredProject) inferredProject = turnProj;

    const { model, effort } = splitModelEffortSuffix(obj.model || null);
    const stepIdx = obj.step_index ?? idx;
    const isBench = benchToolCalls > 0 && benchToolCalls === toolNames.length;

    turns.push({
      kind: "llm_turn",
      turn_id: `trn_ag_${sha1Hex(`${sessionId}|${stepIdx}|${ts}`)}`,
      timestamp: ts,
      harness: "antigravity",
      origin,
      session_id: sessionId,
      project: turnProj || inferredProject,
      cwd: null,
      model: model || obj.model || null,
      requested_model: obj.model || null,
      advisor_model: null,
      effort,
      is_sidechain: false,
      stop_reason: obj.status || null,
      input_tokens: inputTok,
      cache_read_tokens: cacheRead,
      cache_write_tokens: 0,
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: outputTok,
      thinking_tokens: 0,
      thinking_chars: typeof obj.thinking === "string" ? obj.thinking.length : 0,
      total_tokens: totalTok,
      context_window: null,
      tool_calls_count: toolNames.length,
      bench_tool_calls: benchToolCalls,
      tool_names: [...new Set(toolNames)],
      is_bench_overhead: isBench,
      bench_call_kind: isBench ? benchKind || "telemetry" : null,
      explicit_run_id: explicitRunId || null,
      header_run_id: headerRunId,
    });
  }

  // Retroactively populate project on early turns of the same transcript once discovered
  if (inferredProject) {
    for (const t of turns) {
      if (!t.project) t.project = inferredProject;
    }
  }
  return turns;
}

function defaultHarnessRoots(flags) {
  const home = os.homedir();
  const splitPaths = (val) =>
    String(val)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => path.resolve(p));
  const claudeRoots = flags["claude-dir"] ? splitPaths(flags["claude-dir"]) : [path.join(home, ".claude", "projects")];
  const codexRoots = flags["codex-dir"]
    ? splitPaths(flags["codex-dir"])
    : [path.join(home, ".codex", "sessions"), path.join(home, ".codex", "archived_sessions")];
  const agyRoots = flags["antigravity-dir"]
    ? splitPaths(flags["antigravity-dir"])
    : [path.join(home, ".t3", "userdata", "providers", "antigravity"), path.join(home, ".gemini", "antigravity", "brain")];
  return { claudeRoots, codexRoots, agyRoots };
}

// Sizes of the blocks a log records before the first model call (estimated as characters / 4).
// Tool definitions are not written to Claude logs, so whatever is left over is reported as unrecorded.
function startupBlocks(harness, lines) {
  const parts = new Map();
  const add = (label, chars) => chars && parts.set(label, (parts.get(label) || 0) + chars);
  const sizeOf = (list) => (list || []).reduce((n, x) => n + String(x?.content ?? x ?? "").length, 0);
  const seen = new Set();
  let baseChars = 0;
  for (const raw of lines) {
    let o;
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    if (harness === "claude") {
      if (o.type === "assistant" && o.message?.usage) {
        const u = o.message.usage;
        const total = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (total) return { total, parts };
      }
      if (o.type === "user") add("first message", JSON.stringify(o.message?.content || "").length);
      const att = o.attachment;
      if (!att || seen.has(att.type)) continue;
      seen.add(att.type);
      if (att.type === "skill_listing") add("skill list", att.content?.length);
      else if (att.type === "instructions") add("memory files", sizeOf(att.files));
      else if (att.type === "mcp_instructions_delta") add("MCP server instructions", sizeOf(att.addedBlocks));
      else if (att.type === "deferred_tools_delta") add("on-demand tool names", sizeOf(att.addedLines));
      else if (att.type === "agent_listing_delta") add("agent list", sizeOf(att.addedLines));
      else if (att.type === "prompt_snapshot") add("system prompt", sizeOf(att.systemPrompt));
      continue;
    }
    const p = o.payload || {};
    if (o.type === "session_meta") baseChars = String(p.base_instructions?.text || "").length;
    else if (p.type === "token_count" && p.info?.last_token_usage) {
      if (!parts.has("system prompt")) add("system prompt", baseChars);
      return { total: p.info.last_token_usage.input_tokens || 0, parts };
    } else if (p.type === "additional_tools") add("tool definitions", JSON.stringify(p.tools || []).length);
    else if (p.type === "message" && p.role !== "assistant") {
      for (const c of p.content || []) {
        const text = c.text || "";
        const label = text.startsWith("<skills_instructions>")
          ? "skill list"
          : text.startsWith("# AGENTS.md")
            ? "memory files"
            : text.startsWith("## Memory")
              ? "memory summary"
              : text.startsWith("<tools>")
                ? "on-demand tool names"
                : text.startsWith("You are ")
                  ? "system prompt"
                  : p.role === "user"
                    ? "first message"
                    : "other instructions";
        add(label, text.length);
      }
    }
  }
  return null;
}

function describeStartup(harness, flags) {
  const unmeasured = "Its logs do not record what is loaded, so there is no trim advice.";
  if (harness !== "claude" && harness !== "codex") return unmeasured;
  const roots = defaultHarnessRoots(flags);
  const files = walkJsonlFiles(harness === "claude" ? roots.claudeRoots : roots.codexRoots, (n) => n.endsWith(".jsonl"), 5)
    .filter((f) => !/[\\/]subagents[\\/]/.test(f))
    .map((f) => ({ f, started: statSync(f).birthtimeMs }))
    .sort((a, b) => b.started - a.started);
  for (const { f } of files.slice(0, 5)) {
    const found = startupBlocks(harness, readFileSync(f, "utf8").split("\n"));
    if (!found?.parts.size) continue;
    const k = (tokens) => `${Math.round(tokens / 100) / 10}k`;
    const blocks = [...found.parts].map(([label, chars]) => [label, chars / 4]).sort((a, b) => b[1] - a[1]);
    const rest = Math.max(0, found.total - blocks.reduce((n, [, t]) => n + t, 0));
    const check = harness === "claude" ? "/context" : "codex debug prompt-input";
    return `Latest session (${k(found.total)}): ${blocks.map(([label, t]) => `${label} ${k(t)}`).join(", ")}, ${k(rest)} not recorded in the log. Itemise with ${check} before trimming.`;
  }
  return unmeasured;
}

function matchTurnToTaskRun(turn, taskWindows) {
  // 1. Explicit --run <runId> in tool args always wins
  if (turn.explicit_run_id) {
    const explicit = taskWindows.find((w) => w.run_id === turn.explicit_run_id);
    if (explicit) return { matched_run_id: explicit.run_id, role_in_run: "driver" };
  }
  const tsMs = Date.parse(turn.timestamp);
  if (!Number.isFinite(tsMs)) return { matched_run_id: null, role_in_run: "standalone" };
  // 2. A worker transcript's run header wins over the timestamp heuristic; the window check rejects stale headers
  //    (e.g. a brief quoted in a later thread's handoff summary).
  if (turn.header_run_id) {
    const w = taskWindows.find((x) => x.run_id === turn.header_run_id);
    if (w && tsMs >= w.startMs - 2000 && tsMs <= w.endMs + 2000) return { matched_run_id: w.run_id, role_in_run: "worker" };
  }

  const candidates = [];
  for (const w of taskWindows) {
    if (tsMs < w.startMs - 2000 || tsMs > w.endMs + 2000) continue;
    if (w.project && turn.project && w.project.toLowerCase() !== turn.project.toLowerCase()) continue;
    const isWorker = Boolean(
      w.worker_model && turn.model && turn.model.toLowerCase().includes(w.worker_model.toLowerCase()),
    );
    const isDriver = Boolean(
      w.driver_model && turn.model && turn.model.toLowerCase().includes(w.driver_model.toLowerCase()),
    );
    if (!isWorker && !isDriver) continue;
    const role = isWorker && !isDriver ? "worker" : isDriver && !isWorker ? "driver" : w.mode === "inline" ? "driver" : "worker";
    candidates.push({ run_id: w.run_id, role, projectMatch: Boolean(w.project && turn.project) });
  }
  if (candidates.length === 1) return { matched_run_id: candidates[0].run_id, role_in_run: candidates[0].role };
  if (candidates.length > 1) {
    const exactProj = candidates.filter((c) => c.projectMatch);
    if (exactProj.length === 1) return { matched_run_id: exactProj[0].run_id, role_in_run: exactProj[0].role };
  }
  return { matched_run_id: null, role_in_run: "standalone" };
}

// --- Commands ---

function cmdInitStore(positionals, flags) {
  const targetDir = positionals[1] || flags.dir;
  if (!targetDir) return { ok: false, error: "Usage: surg-bench.mjs init-store <directory>" };
  const absDir = path.resolve(targetDir);
  mkdirSync(absDir, { recursive: true });
  const cfg = readUserConfig();
  cfg.dataDir = absDir;
  writeFileSync(USER_CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const store = ensureStoreDirs();
  return { ok: true, configPath: USER_CONFIG_PATH, dataDir: store.dir, gitTracked: store.gitTracked, gitRoot: store.gitRoot };
}

function cmdSessionStart(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const repo = getRepoContext(cwd);
  const dSpec = parseTargetSpec(flags.driver);
  const wSpec = parseTargetSpec(flags.worker);
  const sessionId = flags.session || makeId("ses");
  const { payload, shardPath, store } = appendEventFast({
    kind: "session_start",
    event_id: makeId("evt"),
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    project: flags.project || repo.project,
    repo_root: repo.repoRoot,
    is_git: repo.isGit,
    harness: flags.harness || null,
    skill_version: flags["skill-version"] || DEFAULT_SKILL_VERSION,
    driver_provider: flags["driver-provider"] || dSpec.provider || null,
    driver_model: flags["driver-model"] || dSpec.model || null,
    driver_effort: flags["driver-effort"] || dSpec.effort || null,
    worker_provider: flags["worker-provider"] || wSpec.provider || null,
    worker_model: flags["worker-model"] || wSpec.model || null,
    worker_effort: flags["worker-effort"] || wSpec.effort || null,
    note: flags.note || null,
  });
  return {
    ok: true,
    sessionId,
    eventId: payload.event_id,
    project: payload.project,
    repoRoot: payload.repo_root,
    dataDir: store.dir,
    shardPath,
    gitTracked: store.gitTracked,
  };
}

function cmdSessionEnd(flags) {
  const sessionId = flags.session;
  if (!sessionId) return { ok: false, error: "--session is required" };
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const start = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
  const tasksCount = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE session_id = ?").get(sessionId).n;
  db.close();
  const now = new Date();
  const durationMs = start?.started_at ? now.getTime() - new Date(start.started_at).getTime() : null;
  const { payload } = appendEventFast({
    kind: "session_end",
    event_id: makeId("evt"),
    timestamp: now.toISOString(),
    session_id: sessionId,
    project: start?.project || flags.project || null,
    duration_ms: durationMs,
    tasks_count: tasksCount,
    reason: flags.reason || "user_off",
    note: flags.note || null,
  });
  return { ok: true, sessionId, eventId: payload.event_id, tasksCount, durationMs };
}

function cmdBaseline(flags) {
  const t0 = Date.now();
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const mode = flags.mode || "build";
  const repo = getRepoContext(cwd);

  if (!repo.isGit) {
    return { ok: false, reason: "not_a_git_repo", recommendation: "stay_inline", cwd };
  }

  const stash = git(["stash", "create"], repo.repoRoot);
  if (stash.status !== 0) {
    const err = stash.stderr.trim();
    let reason = "git_stash_create_failed";
    if (/not a valid object|You do not have the initial commit/i.test(err)) reason = "unborn_repo";
    else if (/unmerged|needs merge/i.test(err)) reason = "unmerged_paths";
    else if (/not uptodate|Cannot merge/i.test(err)) reason = "intent_to_add_or_index_error";
    return { ok: false, reason, exitCode: stash.status, stderr: err, recommendation: "stay_inline" };
  }

  const headRev = git(["rev-parse", "--verify", "HEAD"], repo.repoRoot);
  const headShaAtBase = headRev.status === 0 ? headRev.stdout.trim() : null;
  let baseSha = stash.stdout.trim();
  const cleanTracked = baseSha.length === 0;
  if (cleanTracked) {
    if (!headShaAtBase) {
      return { ok: false, reason: "unborn_repo", stderr: headRev.stderr.trim(), recommendation: "stay_inline" };
    }
    baseSha = headShaAtBase;
  }

  const porcelain = git(["status", "--porcelain=v1", "-uall", "-z"], repo.repoRoot);
  if (porcelain.status !== 0) {
    return { ok: false, reason: "git_status_failed", stderr: porcelain.stderr.trim(), recommendation: "stay_inline" };
  }
  const parsedStatus = parsePorcelainZ(porcelain.stdout);

  const cachedRaw = git(["diff", "--cached", "--raw", "-z"], repo.repoRoot);
  const indexSnapshot = cachedRaw.status === 0 ? parseIndexRawZ(cachedRaw.stdout) : {};

  const allowlist = parseCsv(flags.allow).map((p) => {
    const keepTrailingSlash = p.endsWith("/") || p.endsWith("\\");
    const rel = normRelPath(p, repo.repoRoot, cwd);
    return keepTrailingSlash && !rel.endsWith("/") ? `${rel}/` : rel;
  });
  const oracleFiles = parseCsv(flags.oracle).map((p) => normRelPath(p, repo.repoRoot, cwd));

  const requiredPaths = parseCsv(flags.require);
  const missingRequired = [];
  for (const p of requiredPaths) {
    const abs = path.isAbsolute(p) ? p : path.resolve(repo.repoRoot, p);
    if (!existsSync(abs)) missingRequired.push(p);
  }
  if (missingRequired.length > 0) {
    return {
      ok: false,
      reason: "preflight_missing_paths",
      missingPaths: missingRequired,
      recommendation: "verify_sdk_or_target_paths_before_dispatch",
    };
  }

  const oracleHashes = {};
  const missingOracles = [];
  for (const rel of oracleFiles) {
    const h = hashFile(path.join(repo.repoRoot, rel));
    if (h === null) missingOracles.push(rel);
    else oracleHashes[rel] = h;
  }

  const untrackedHashes = {};
  const untrackedSet = parsedStatus.untracked;
  const hashAllUntracked = untrackedSet.length <= 500;
  for (const rel of untrackedSet) {
    if (hashAllUntracked || matchesAllowlist(rel, allowlist)) {
      const h = hashFile(path.join(repo.repoRoot, rel));
      if (h !== null) untrackedHashes[rel] = h;
    }
  }

  const dSpec = parseTargetSpec(flags.driver);
  const wSpec = parseTargetSpec(flags.worker);
  const runId = flags.run || makeId("run");
  const { baselinesDir } = ensureStoreDirs();
  const snapshotPath = path.join(baselinesDir, `${runId}.json`);
  const toolElapsedMs = Date.now() - t0;

  const snapshot = {
    schema_version: SCHEMA_VERSION,
    runId,
    sessionId: flags.session || null,
    mode,
    taskKind: flags["task-kind"] || null,
    project: flags.project || repo.project,
    projectExplicit: Boolean(flags.project),
    repoRoot: repo.repoRoot,
    skillVersion: flags["skill-version"] || DEFAULT_SKILL_VERSION,
    driver: {
      provider: flags["driver-provider"] || dSpec.provider || null,
      model: flags["driver-model"] || dSpec.model || null,
      effort: flags["driver-effort"] || dSpec.effort || null,
    },
    worker: {
      provider: flags["worker-provider"] || wSpec.provider || null,
      model: flags["worker-model"] || wSpec.model || null,
      effort: flags["worker-effort"] || wSpec.effort || null,
    },
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    baselineToolMs: toolElapsedMs,
    baseSha,
    headShaAtBase,
    cleanTrackedStart: cleanTracked,
    allowlist,
    oracleFiles,
    oracleHashes,
    baselineTrackedStatus: parsedStatus.tracked,
    baselineUntracked: untrackedSet,
    untrackedHashes,
    untrackedHashingComplete: hashAllUntracked,
    indexSnapshot,
    note: flags.note || null,
  };
  writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");

  return {
    ok: true,
    runId,
    mode,
    baseSha,
    project: snapshot.project,
    allowlist,
    oracleHashes,
    missingOracles,
    toolElapsedMs,
  };
}

function cmdAudit(flags) {
  const t0 = Date.now();
  const runId = flags.run;
  if (!runId) return { ok: false, error: "--run is required" };
  const { baselinesDir } = ensureStoreDirs();
  const snapshotPath = path.join(baselinesDir, `${runId}.json`);
  if (!existsSync(snapshotPath)) {
    return { ok: false, error: `Baseline snapshot not found for run ${runId}` };
  }
  const snap = JSON.parse(readFileSync(snapshotPath, "utf8"));
  const repoRoot = flags.cwd ? path.resolve(flags.cwd) : snap.repoRoot;
  const durationMs = Math.max(0, Date.now() - snap.startedAtMs);

  const numstatRes = git(["diff", "--numstat", "-z", snap.baseSha], repoRoot);
  if (numstatRes.status !== 0) {
    return { ok: false, error: "git diff failed", stderr: numstatRes.stderr.trim() };
  }
  const trackedDelta = parseNumstatZ(numstatRes.stdout);

  const porcelain = git(["status", "--porcelain=v1", "-uall", "-z"], repoRoot);
  const nowStatus = parsePorcelainZ(porcelain.stdout);

  const cachedRaw = git(["diff", "--cached", "--raw", "-z"], repoRoot);
  const nowIndex = cachedRaw.status === 0 ? parseIndexRawZ(cachedRaw.stdout) : {};

  const indexChangedPaths = [];
  const allIndexKeys = new Set([...Object.keys(snap.indexSnapshot || {}), ...Object.keys(nowIndex)]);
  for (const k of allIndexKeys) {
    if ((snap.indexSnapshot || {})[k] !== nowIndex[k]) indexChangedPaths.push(k);
  }
  const indexMutated = indexChangedPaths.length > 0;

  const baseUntrackedKeys = new Set((snap.baselineUntracked || []).map(cmpKey));
  const newUntrackedFiles = [];
  const modifiedPreExistingUntracked = [];
  let newFileLines = 0;

  for (const rel of nowStatus.untracked) {
    if (!baseUntrackedKeys.has(cmpKey(rel))) {
      newUntrackedFiles.push(rel);
      newFileLines += countTextLines(path.join(repoRoot, rel));
    } else if (snap.untrackedHashes && snap.untrackedHashes[rel] !== undefined) {
      const nowHash = hashFile(path.join(repoRoot, rel));
      if (nowHash !== snap.untrackedHashes[rel]) modifiedPreExistingUntracked.push(rel);
    }
  }

  const nowUntrackedKeys = new Set(nowStatus.untracked.map(cmpKey));
  const deletedPreExistingUntracked = (snap.baselineUntracked || []).filter(
    (rel) => !nowUntrackedKeys.has(cmpKey(rel)) && !trackedDelta.files.some((f) => cmpKey(f.path) === cmpKey(rel)),
  );

  const touchedSet = new Set();
  for (const f of trackedDelta.files) touchedSet.add(f.path);
  for (const p of newUntrackedFiles) touchedSet.add(p);
  for (const p of modifiedPreExistingUntracked) touchedSet.add(p);
  for (const p of deletedPreExistingUntracked) touchedSet.add(p);
  for (const p of indexChangedPaths) touchedSet.add(p);
  const allTouched = [...touchedSet].sort();

  const oracleTampered = [];
  for (const [rel, expectedHash] of Object.entries(snap.oracleHashes || {})) {
    const nowHash = hashFile(path.join(repoRoot, rel));
    if (nowHash !== expectedHash) oracleTampered.push({ file: rel, expected: expectedHash, actual: nowHash });
  }

  const isReadOnlyMode = snap.mode === "probe" || snap.mode === "judge";
  const outOfAllowlist = isReadOnlyMode ? allTouched : allTouched.filter((p) => !matchesAllowlist(p, snap.allowlist || []));

  const testInfraTouched = isReadOnlyMode
    ? []
    : allTouched.filter((p) => TEST_INFRA_RE.test(p) && !matchesAllowlist(p, snap.allowlist || []));

  let forbiddenHits = [];
  if (!isReadOnlyMode && allTouched.length > 0) {
    const diffRes = git(["diff", "-U0", "--no-color", snap.baseSha], repoRoot);
    if (diffRes.status === 0 && diffRes.stdout) forbiddenHits.push(...scanDiffForForbidden(diffRes.stdout));
    for (const rel of [...newUntrackedFiles, ...modifiedPreExistingUntracked]) {
      forbiddenHits.push(...scanFileForForbidden(rel, path.join(repoRoot, rel)));
    }
  }

  const linesAdded = trackedDelta.linesAdded + newFileLines;
  const linesRemoved = trackedDelta.linesRemoved;
  const clean = allTouched.length === 0 && !indexMutated;
  const passGates = isReadOnlyMode
    ? clean
    : outOfAllowlist.length === 0 && oracleTampered.length === 0 && !indexMutated && forbiddenHits.length === 0;

  const auditToolMs = Date.now() - t0;
  const auditResult = {
    auditedAt: new Date().toISOString(),
    durationMs,
    toolElapsedMs: (snap.baselineToolMs || 0) + auditToolMs,
    clean,
    passGates,
    filesChangedCount: allTouched.length,
    trackedFilesChanged: trackedDelta.files.map((f) => f.path),
    newFiles: newUntrackedFiles,
    modifiedPreExistingUntracked,
    deletedPreExistingUntracked,
    indexMutated,
    indexChangedPaths,
    linesAdded,
    linesRemoved,
    outOfAllowlist,
    testInfraTouched,
    oracleTampered,
    forbiddenHits,
  };

  snap.auditResult = auditResult;
  writeFileSync(snapshotPath, JSON.stringify(snap, null, 2) + "\n", "utf8");

  let rec = null;
  if (flags.record) rec = cmdRecord({ ...flags, run: runId, cwd: repoRoot });

  return {
    ok: !rec || rec.ok,
    ...(rec && !rec.ok ? { error: rec.error } : {}),
    runId,
    mode: snap.mode,
    baseSha: snap.baseSha,
    recordedEventId: rec?.eventId || null,
    gateStatus: rec?.gateStatus ?? null,
    ...auditResult,
  };
}

// Audit findings that stop a run from being recorded as plainly "accepted".
function auditGateFailures(audit, outcome) {
  if (!audit) return [];
  const f = [];
  if (audit.outOfAllowlist?.length) f.push(`out_of_allowlist:${audit.outOfAllowlist.length}`);
  if (audit.oracleTampered?.length) f.push(`oracle_tampered:${audit.oracleTampered.length}`);
  if (audit.indexMutated) f.push("index_mutated");
  if (audit.forbiddenHits?.length) f.push(`forbidden:${audit.forbiddenHits.length}`);
  if (outcome === "step0_stop" && audit.filesChangedCount > 0) f.push(`step0_edits:${audit.filesChangedCount}`);
  return f;
}

function cmdRecord(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const repo = getRepoContext(cwd);
  const store = ensureStoreDirs();

  let snap = null;
  if (flags.run) {
    const snapPath = path.join(store.baselinesDir, `${flags.run}.json`);
    if (existsSync(snapPath)) snap = JSON.parse(readFileSync(snapPath, "utf8"));
  }

  const sessionId = flags.session || snap?.sessionId || null;
  // Avoid scanning shards/SQLite unless session metadata is needed
  let sessionStart = null;
  if (sessionId && (!flags.project || (!flags.driver && !snap?.driver?.model))) {
    const shards = listShardFiles(store);
    for (let i = shards.length - 1; i >= 0 && !sessionStart; i--) {
      const lines = readFileSync(shards[i], "utf8").split(/\r?\n/);
      for (let j = lines.length - 1; j >= 0; j--) {
        if (!lines[j] || !lines[j].includes(sessionId)) continue;
        try {
          const e = JSON.parse(lines[j]);
          if (e.kind === "session_start" && e.session_id === sessionId) {
            sessionStart = e;
            break;
          }
        } catch {}
      }
    }
  }

  const dSpec = parseTargetSpec(flags.driver);
  const wSpec = parseTargetSpec(flags.worker);
  const audit = snap?.auditResult || null;
  const mode = flags.mode || snap?.mode || "inline";
  const outcome = flags.outcome || (audit ? (audit.passGates ? "accepted" : "review_rejected") : "accepted");

  const gateFailures = auditGateFailures(audit, outcome);
  const overrideReason = typeof flags.override === "string" ? flags.override.trim() : "";
  if (gateFailures.length && outcome === "accepted" && !overrideReason) {
    return {
      ok: false,
      error: `Gates failed (${gateFailures.join(", ")}): record the real outcome, or keep 'accepted' with --override "<reason>"`,
      gateFailures,
    };
  }
  const gateStatus = !audit ? null : !gateFailures.length ? "pass" : outcome === "accepted" ? "overridden" : "blocked";

  const project =
    flags.project ||
    (snap?.projectExplicit ? snap.project : null) ||
    sessionStart?.project ||
    snap?.project ||
    repo.project;

  const { payload } = appendEventFast({
    kind: "task",
    event_id: makeId("evt"),
    timestamp: new Date().toISOString(),
    started_at: snap?.startedAt || null,
    session_id: sessionId,
    run_id: flags.run || null,
    project,
    repo_root: snap?.repoRoot || sessionStart?.repo_root || repo.repoRoot,
    skill_version: flags["skill-version"] || snap?.skillVersion || sessionStart?.skill_version || DEFAULT_SKILL_VERSION,
    mode,
    task_kind: flags["task-kind"] || flags.kind || snap?.taskKind || "other",
    outcome,
    driver_provider: flags["driver-provider"] || dSpec.provider || snap?.driver?.provider || sessionStart?.driver_provider || null,
    driver_model: flags["driver-model"] || dSpec.model || snap?.driver?.model || sessionStart?.driver_model || null,
    driver_effort: flags["driver-effort"] || dSpec.effort || snap?.driver?.effort || sessionStart?.driver_effort || null,
    worker_provider:
      mode === "inline" ? null : flags["worker-provider"] || wSpec.provider || snap?.worker?.provider || sessionStart?.worker_provider || null,
    worker_model:
      mode === "inline" ? null : flags["worker-model"] || wSpec.model || snap?.worker?.model || sessionStart?.worker_model || null,
    worker_effort:
      mode === "inline" ? null : flags["worker-effort"] || wSpec.effort || snap?.worker?.effort || sessionStart?.worker_effort || null,
    routing_reason: flags["routing-reason"] || null,
    strikes_write:
      parseOptionalInt(flags["strikes-write"]) ?? (outcome === "review_rejected" || outcome === "oracle_failed" ? 1 : 0),
    step0_stops: parseOptionalInt(flags["step0-stops"]) ?? (outcome === "step0_stop" ? 1 : 0),
    oracle_passed: parseOptionalBool(flags["oracle-passed"]),
    oracle_tampered: audit ? audit.oracleTampered.length > 0 : parseOptionalBool(flags["oracle-tampered"]) ?? false,
    allowlist_violations: audit ? audit.outOfAllowlist.length : parseOptionalInt(flags["allowlist-violations"]) ?? 0,
    index_mutated: audit ? audit.indexMutated : parseOptionalBool(flags["index-mutated"]) ?? false,
    forbidden_hits: audit ? audit.forbiddenHits.length : parseOptionalInt(flags["forbidden-hits"]) ?? 0,
    unresolved_doubts: parseOptionalBool(flags["unresolved-doubts"]) ?? false,
    duration_ms: parseOptionalInt(flags["duration-ms"]) ?? audit?.durationMs ?? null,
    tool_elapsed_ms: audit?.toolElapsedMs ?? null,
    files_changed: parseOptionalInt(flags.files) ?? audit?.filesChangedCount ?? null,
    new_files: parseOptionalInt(flags["new-files"]) ?? audit?.newFiles?.length ?? null,
    lines_added: parseOptionalInt(flags["lines-added"]) ?? audit?.linesAdded ?? null,
    lines_removed: parseOptionalInt(flags["lines-removed"]) ?? audit?.linesRemoved ?? null,
    driver_turns: parseOptionalInt(flags["driver-turns"]),
    worker_turns: parseOptionalInt(flags["worker-turns"]),
    driver_input_tokens: parseOptionalInt(flags["driver-in"]),
    driver_cached_tokens: parseOptionalInt(flags["driver-cached"]),
    driver_output_tokens: parseOptionalInt(flags["driver-out"]),
    worker_input_tokens: parseOptionalInt(flags["worker-in"]),
    worker_cached_tokens: parseOptionalInt(flags["worker-cached"]),
    worker_output_tokens: parseOptionalInt(flags["worker-out"]),
    estimated_cost_usd: parseOptionalFloat(flags["cost-usd"]),
    base_sha: snap?.baseSha || flags["base-sha"] || null,
    gate_status: gateStatus,
    gate_failures: gateFailures.length ? gateFailures.join(",") : null,
    gate_override_reason: gateStatus === "overridden" ? overrideReason : null,
    tags: parseCsv(flags.tags),
    note: flags.note || null,
  });

  return {
    ok: true,
    gateStatus,
    eventId: payload.event_id,
    runId: payload.run_id,
    project: payload.project,
    mode: payload.mode,
    outcome: payload.outcome,
    durationMs: payload.duration_ms,
    filesChanged: payload.files_changed,
    linesAdded: payload.lines_added,
    linesRemoved: payload.lines_removed,
  };
}

function cmdAnnotate(flags) {
  const targetId = flags.id || null;
  const targetRun = flags.run || null;
  if (!targetId && !targetRun) return { ok: false, error: "--id <eventId> or --run <runId> is required" };
  const patch = {};
  const assign = (k, v) => {
    if (v !== null && v !== undefined) patch[k] = v;
  };
  assign("regression", parseOptionalBool(flags.regression));
  assign("quality", parseOptionalInt(flags.quality));
  assign("oracle_passed", parseOptionalBool(flags["oracle-passed"]));
  assign("rework_within_14d", parseOptionalBool(flags.rework));
  assign("driver_input_tokens", parseOptionalInt(flags["driver-in"]));
  assign("driver_cached_tokens", parseOptionalInt(flags["driver-cached"]));
  assign("driver_output_tokens", parseOptionalInt(flags["driver-out"]));
  assign("worker_input_tokens", parseOptionalInt(flags["worker-in"]));
  assign("worker_cached_tokens", parseOptionalInt(flags["worker-cached"]));
  assign("worker_output_tokens", parseOptionalInt(flags["worker-out"]));
  assign("estimated_cost_usd", parseOptionalFloat(flags["cost-usd"]));
  if (flags.tags) patch.tags = parseCsv(flags.tags);
  if (flags.note) patch.note = String(flags.note);
  if (Object.keys(patch).length === 0) return { ok: false, error: "No annotation fields provided" };

  const { payload } = appendEventFast({
    kind: "annotation",
    event_id: makeId("ann"),
    timestamp: new Date().toISOString(),
    target_event_id: targetId,
    target_run_id: targetRun,
    patch,
  });
  return { ok: true, annotationId: payload.event_id, targetId, targetRun, patch };
}

function cmdOracle(flags) {
  const t0 = Date.now();
  const runId = flags.run;
  const cmdStr = typeof flags.cmd === "string" ? flags.cmd.trim() : "";
  if (!runId) return { ok: false, error: "--run <runId> is required" };
  if (!cmdStr) return { ok: false, error: '--cmd "<oracle command>" is required' };

  const { baselinesDir } = ensureStoreDirs();
  const snapshotPath = path.join(baselinesDir, `${runId}.json`);
  if (!existsSync(snapshotPath)) {
    return { ok: false, error: `Baseline snapshot not found for run ${runId}` };
  }
  const snap = JSON.parse(readFileSync(snapshotPath, "utf8"));
  const repoRoot = flags.cwd ? path.resolve(flags.cwd) : snap.repoRoot;
  const tailLines = Math.max(5, Math.min(80, parseOptionalInt(flags.tail) ?? 20));

  // Verify hash-locked oracle files BEFORE executing anything
  const oracleTampered = [];
  for (const [rel, expectedHash] of Object.entries(snap.oracleHashes || {})) {
    const nowHash = hashFile(path.join(repoRoot, rel));
    if (nowHash !== expectedHash) oracleTampered.push({ file: rel, expected: expectedHash, actual: nowHash });
  }
  if (oracleTampered.length > 0) {
    return {
      ok: false,
      runId,
      oracleHashesOk: false,
      oracleTampered,
      passed: false,
      error: "Oracle file hash mismatch — refusing to run tampered oracle.",
    };
  }

  const shell = IS_WINDOWS ? "powershell" : "sh";
  const shellArgs = IS_WINDOWS ? ["-NoProfile", "-Command", cmdStr] : ["-c", cmdStr];
  const res = spawnSync(shell, shellArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const exitCode = res.status ?? (res.error ? 1 : 0);
  const combined = `${res.stdout || ""}${res.stderr ? (res.stdout ? "\n" : "") + res.stderr : ""}`;
  const logPath = path.join(os.tmpdir(), `surg-oracle-${runId}-${Date.now()}.log`);
  writeFileSync(logPath, combined, "utf8");

  const rawLines = combined.split(/\r?\n/);
  const nonEmpty = rawLines.filter((l) => l.trim().length > 0);
  const tail = nonEmpty.slice(-tailLines).map((l) => (l.length > 220 ? l.slice(0, 220) + "..." : l));
  const durationMs = Date.now() - t0;

  return {
    ok: true,
    runId,
    oracleHashesOk: true,
    oracleTampered: [],
    exitCode,
    passed: exitCode === 0,
    durationMs,
    totalLines: rawLines.length,
    logPath,
    tail,
  };
}

function latestCapsulePath(project) {
  const safeSlug = String(project || "repo").replace(/[^A-Za-z0-9._-]+/g, "_");
  return path.join(os.tmpdir(), `surg-capsule-${safeSlug}-latest.md`);
}

function cmdCapsule(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const repo = getRepoContext(cwd);
  const project = flags.project || repo.project;
  const latestPath = latestCapsulePath(project);

  if (flags.latest) {
    if (!existsSync(latestPath)) {
      return { ok: false, project, latestPath, error: `No State Capsule found for "${project}" at ${latestPath}.` };
    }
    const content = readFileSync(latestPath, "utf8");
    if ((flags.format || "json").toLowerCase() === "text") {
      process.stdout.write(content);
      return null;
    }
    return {
      ok: true,
      project,
      latestPath,
      chars: content.length,
      estTokens: Math.ceil(content.length / 4),
      content,
    };
  }

  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const limit = Math.max(1, Math.min(25, parseOptionalInt(flags.limit) ?? 10));

  const recentRuns = db
    .prepare("SELECT * FROM v_tasks WHERE LOWER(COALESCE(project,'')) = LOWER(?) ORDER BY timestamp DESC LIMIT ?")
    .all(project, limit)
    .reverse();
  const activeLessons = db
    .prepare("SELECT * FROM lessons WHERE LOWER(project) IN (LOWER(?), 'global') AND status = 'active' ORDER BY updated_at DESC LIMIT ?")
    .all(project, MAX_ACTIVE_LESSONS_PER_PROJECT);
  db.close();

  let sinceRef = typeof flags.since === "string" ? flags.since.trim() : "";
  if (sinceRef && sinceRef.startsWith("run_")) {
    const snapPath = path.join(store.baselinesDir, `${sinceRef}.json`);
    if (existsSync(snapPath)) {
      try {
        sinceRef = JSON.parse(readFileSync(snapPath, "utf8")).baseSha || "";
      } catch {}
    } else {
      const found = recentRuns.find((r) => r.run_id === sinceRef);
      sinceRef = found?.base_sha || "";
    }
  }

  let branch = "(non-git)";
  let headSha = "(none)";
  let commits = [];
  let dirtySummary = [];
  if (repo.isGit) {
    branch = git(["rev-parse", "--abbrev-ref", "HEAD"], repo.repoRoot).stdout.trim() || "(detached)";
    headSha = git(["rev-parse", "--short", "HEAD"], repo.repoRoot).stdout.trim() || "(unborn)";
    const logArgs = sinceRef ? ["log", "--oneline", "-n", "15", `${sinceRef}..HEAD`] : ["log", "--oneline", "-n", "10"];
    const lg = git(logArgs, repo.repoRoot);
    if (lg.status === 0) commits = lg.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const st = git(["status", "--short"], repo.repoRoot);
    if (st.status === 0) dirtySummary = st.stdout.split(/\r?\n/).filter(Boolean).slice(0, 20);
  }

  const decisions = parseCsv(flags.decisions);
  const rejected = parseCsv(flags.rejected);
  const risks = parseCsv(flags.risks);
  const anchors = parseCsv(flags.anchors);
  const workerHint = typeof flags.worker === "string" ? flags.worker : "<worker>";
  const nextStep = typeof flags.next === "string" ? flags.next : "Continue next verified batch item.";

  const lines = [
    `# /surg State Capsule — ${project}`,
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Repo:** \`${repo.repoRoot}\` · **Branch:** \`${branch}\` · **HEAD:** \`${headSha}\``,
    `- **Dirty files:** ${dirtySummary.length ? dirtySummary.length : "clean"}`,
    ``,
  ];

  if (commits.length) {
    lines.push(`## Commits Since ${sinceRef ? sinceRef.slice(0, 10) : "Recent"}`);
    for (const c of commits) lines.push(`- \`${c}\``);
    lines.push(``);
  }

  if (recentRuns.length) {
    lines.push(`## Recent /surg Ledger (${recentRuns.length})`);
    for (const r of recentRuns) {
      const doubts = r.unresolved_doubts ? " [DOUBTS]" : "";
      const oracle = r.oracle_passed === 1 ? "oracle=PASS" : r.oracle_passed === 0 ? "oracle=FAIL" : "oracle=?";
      lines.push(
        `- \`${r.run_id || r.event_id}\` | ${r.mode}/${r.task_kind} | **${r.outcome}** (${oracle}${doubts}) | ${r.files_changed ?? 0}f +${r.lines_added ?? 0}/-${r.lines_removed ?? 0}${r.note ? ` — ${r.note.slice(0, 90)}` : ""}`,
      );
    }
    lines.push(``);
  }

  if (decisions.length) {
    lines.push(`## Decisions Locked`);
    for (const d of decisions) lines.push(`- ${d}`);
    lines.push(``);
  }
  if (rejected.length) {
    lines.push(`## Rejected Alternatives`);
    for (const r of rejected) lines.push(`- ${r}`);
    lines.push(``);
  }
  if (risks.length) {
    lines.push(`## Open Risks / Doubts`);
    for (const r of risks) lines.push(`- ${r}`);
    lines.push(``);
  }
  if (anchors.length) {
    lines.push(`## Key Source Anchors`);
    for (const a of anchors) lines.push(`- \`${a}\``);
    lines.push(``);
  }
  if (activeLessons.length) {
    lines.push(`## Active surg Gotchas (${activeLessons.length})`);
    for (const l of activeLessons) {
      const evCount = JSON.parse(l.evidence_runs_json || "[]").length;
      lines.push(`- ${l.rule}${l.check_cmd ? ` (check: \`${l.check_cmd}\`)` : ""} [n=${evCount}]`);
    }
    lines.push(``);
  }
  if (dirtySummary.length) {
    lines.push(`## Working Tree (Top ${dirtySummary.length})`);
    for (const d of dirtySummary) lines.push(`- \`${d}\``);
    lines.push(``);
  }

  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const outPath = path.resolve(flags.out || path.join(os.tmpdir(), `surg-capsule-${project}-${stamp}.md`));
  lines.push(
    `## Resume in Fresh Thread`,
    `1. Open the Ready/Idle fresh T3 thread on \`${repo.repoRoot}\` (or start a fresh thread).`,
    `2. Quick resume: type \`/surg resume\` (auto-reads \`${latestPath}\`).`,
    `3. Or explicit: \`/surg ${workerHint}\` → \`Read ${latestPath} and execute: ${nextStep}\``,
    ``,
  );

  const markdown = lines.join("\n");
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown, "utf8");
  if (path.resolve(latestPath) !== outPath) {
    mkdirSync(path.dirname(latestPath), { recursive: true });
    writeFileSync(latestPath, markdown, "utf8");
  }
  return {
    ok: true,
    project,
    outPath,
    latestPath,
    chars: markdown.length,
    estTokens: Math.ceil(markdown.length / 4),
    runsIncluded: recentRuns.length,
    lessonsIncluded: activeLessons.length,
    commitsIncluded: commits.length,
  };
}

function cmdLesson(positionals, flags) {
  const action = (positionals[1] || "list").toLowerCase();
  const store = ensureStoreDirs();

  if (action === "add") {
    const project = flags.project || getRepoContext(flags.cwd ? path.resolve(flags.cwd) : process.cwd()).project;
    const rule = typeof flags.rule === "string" ? flags.rule.trim() : "";
    const runId = typeof flags.run === "string" ? flags.run.trim() : "";
    if (!rule) return { ok: false, error: '--rule "<concise lesson>" is required' };
    if (!runId) return { ok: false, error: "--run <runId> is required (lessons must be anchored to a real run)" };

    const { db } = syncDatabase(store);
    const active = db
      .prepare("SELECT * FROM lessons WHERE LOWER(project) = LOWER(?) AND status = 'active'")
      .all(project);
    const normRule = rule.toLowerCase().replace(/\s+/g, " ");
    const match = active.find((l) => l.rule.toLowerCase().replace(/\s+/g, " ") === normRule);
    db.close();

    if (!match && active.length >= MAX_ACTIVE_LESSONS_PER_PROJECT) {
      return {
        ok: false,
        error: `Project "${project}" already has ${active.length} active lessons (cap=${MAX_ACTIVE_LESSONS_PER_PROJECT}). Retire an obsolete lesson first with: surg-bench.mjs lesson retire --id <lessonId>`,
      };
    }

    const lessonId = match ? match.lesson_id : `les_${sha1Hex(`${project.toLowerCase()}|${normRule}`).slice(0, 12)}`;
    const prevRuns = match ? JSON.parse(match.evidence_runs_json || "[]") : [];
    const distinctRuns = [...new Set([...prevRuns, runId])];
    const now = new Date().toISOString();
    appendEventFast({
      kind: "lesson",
      event_id: makeId("evt"),
      timestamp: now,
      created_at: match?.created_at || now,
      lesson_id: lessonId,
      project,
      rule,
      evidence_runs: distinctRuns,
      check_cmd: flags.check || match?.check_cmd || null,
      dep_spec: flags.dep || match?.dep_spec || null,
      status: "active",
    });
    return { ok: true, lessonId, project, rule, distinctEvidenceCount: distinctRuns.length, deduplicated: Boolean(match) };
  }

  if (action === "retire") {
    const lessonId = flags.id;
    if (!lessonId) return { ok: false, error: "--id <lessonId> is required" };
    appendEventFast({
      kind: "lesson_retire",
      event_id: makeId("evt"),
      timestamp: new Date().toISOString(),
      lesson_id: lessonId,
      reason: flags.reason || "retired",
    });
    return { ok: true, lessonId, status: "retired", reason: flags.reason || "retired" };
  }

  if (action === "list") {
    const { db } = syncDatabase(store);
    const clauses = [];
    const params = [];
    if (flags.project) {
      clauses.push("LOWER(project) IN (LOWER(?), 'global')");
      params.push(flags.project);
    }
    if (!flags["include-retired"]) clauses.push("status = 'active'");
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM lessons ${where} ORDER BY project, updated_at DESC`).all(...params);
    db.close();

    const formatted = rows.map((r) => ({
      ...r,
      evidence_runs: JSON.parse(r.evidence_runs_json || "[]"),
      evidence_count: JSON.parse(r.evidence_runs_json || "[]").length,
    }));
    const fmt = (flags.format || "text").toLowerCase();
    if (fmt === "json") return { ok: true, count: formatted.length, lessons: formatted };
    if (fmt === "md" || fmt === "markdown") {
      const out = [`## surg gotchas`];
      if (!formatted.length) out.push(`- (none recorded yet)`);
      for (const l of formatted) {
        out.push(`- [${l.project}] ${l.rule}${l.check_cmd ? ` — check: \`${l.check_cmd}\`` : ""} (\`${l.lesson_id}\`, n=${l.evidence_count})`);
      }
      process.stdout.write(out.join("\n") + "\n");
      return null;
    }
    if (!formatted.length) {
      process.stdout.write("(0 active lessons)\n");
      return null;
    }
    for (const l of formatted) {
      process.stdout.write(
        `${l.lesson_id}  [${l.project}]  (${l.status}, n=${l.evidence_count})  ${l.rule}${l.check_cmd ? `  [check: ${l.check_cmd}]` : ""}\n`,
      );
    }
    return null;
  }

  return { ok: false, error: "Usage: surg-bench.mjs lesson <add|list|retire> [flags]" };
}

function cmdReplay(positionals, flags) {
  const action = (positionals[1] || "compare").toLowerCase();
  const store = ensureStoreDirs();
  mkdirSync(store.replaysDir, { recursive: true });
  const setName = String(flags.set || flags.name || "default").replace(/[^a-zA-Z0-9_-]+/g, "-");
  const manifestPath = path.join(store.replaysDir, `${setName}.json`);

  if (action === "init") {
    if (!existsSync(manifestPath)) {
      writeFileSync(
        manifestPath,
        JSON.stringify({ name: setName, created_at: new Date().toISOString(), tasks: [] }, null, 2) + "\n",
        "utf8",
      );
    }
    return { ok: true, set: setName, manifestPath };
  }

  if (action === "add") {
    const id = flags.id;
    const base = flags.base;
    const oracle = flags.oracle;
    if (!id || !base || !oracle) return { ok: false, error: "--id, --base <sha>, and --oracle <cmd> are required" };
    const manifest = existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, "utf8"))
      : { name: setName, created_at: new Date().toISOString(), tasks: [] };
    const repo = flags.repo ? path.resolve(flags.repo) : getRepoContext(process.cwd()).repoRoot;
    const entry = {
      id,
      repo_root: repo,
      project: flags.project || path.basename(repo),
      base_sha: base,
      oracle_cmd: oracle,
      task_kind: flags["task-kind"] || flags.kind || "other",
      description: flags.desc || flags.note || "",
      added_at: new Date().toISOString(),
    };
    const idx = manifest.tasks.findIndex((t) => t.id === id);
    if (idx >= 0) manifest.tasks[idx] = entry;
    else manifest.tasks.push(entry);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    return { ok: true, set: setName, manifestPath, taskCount: manifest.tasks.length, entry };
  }

  if (action === "record") {
    const taskId = flags.id;
    const variant = flags.variant;
    const passed = parseOptionalBool(flags.passed);
    if (!taskId || !variant || passed === null) {
      return { ok: false, error: "--id <taskId>, --variant <name>, and --passed <true|false> are required" };
    }
    const { payload } = appendEventFast({
      kind: "replay_run",
      event_id: makeId("rpl"),
      timestamp: new Date().toISOString(),
      replay_set: setName,
      task_id: taskId,
      variant,
      run_id: flags.run || null,
      passed,
      driver_tokens: parseOptionalInt(flags["driver-tokens"]),
      worker_tokens: parseOptionalInt(flags["worker-tokens"]),
      duration_ms: parseOptionalInt(flags["duration-ms"]),
      note: flags.note || null,
    });
    return { ok: true, eventId: payload.event_id, set: setName, taskId, variant, passed };
  }

  if (action === "compare") {
    const { db } = syncDatabase(store);
    const rows = db.prepare("SELECT * FROM replay_runs WHERE replay_set = ? ORDER BY timestamp ASC").all(setName);
    db.close();

    const byVariant = {};
    for (const r of rows) {
      if (!byVariant[r.variant]) byVariant[r.variant] = [];
      byVariant[r.variant].push(r);
    }
    const summary = {};
    for (const [variant, list] of Object.entries(byVariant)) {
      const passed = list.filter((x) => x.passed === 1).length;
      const dToks = list.map((x) => x.driver_tokens).filter((x) => typeof x === "number").sort((a, b) => a - b);
      const wToks = list.map((x) => x.worker_tokens).filter((x) => typeof x === "number").sort((a, b) => a - b);
      const durs = list.map((x) => x.duration_ms).filter((x) => typeof x === "number").sort((a, b) => a - b);
      summary[variant] = {
        runs: list.length,
        tasksCovered: new Set(list.map((x) => x.task_id)).size,
        passCI: wilsonCI(passed, list.length),
        medianDriverTokens: percentile(dToks, 50),
        medianWorkerTokens: percentile(wToks, 50),
        medianDurationMs: percentile(durs, 50),
      };
    }
    if ((flags.format || "text").toLowerCase() === "json") {
      return { ok: true, set: setName, manifestExists: existsSync(manifestPath), summary, runs: rows };
    }
    const out = [`=== Replay Set Comparison: ${setName} ===`];
    if (!Object.keys(summary).length) out.push("  (no replay runs recorded yet)");
    for (const [v, s] of Object.entries(summary)) {
      const ci = s.passCI;
      out.push(
        `  ${v.padEnd(18)} n=${String(s.runs).padEnd(3)} pass=${fmtPct(ci.ratePct)} [${fmtPct(ci.loPct)}-${fmtPct(ci.hiPct)}]  med_driver=${fmtTok(s.medianDriverTokens).padEnd(8)} med_worker=${fmtTok(s.medianWorkerTokens).padEnd(8)} med_dur=${fmtMs(s.medianDurationMs)}`,
      );
    }
    process.stdout.write(out.join("\n") + "\n");
    return null;
  }

  return { ok: false, error: "Usage: surg-bench.mjs replay <init|add|record|compare> [flags]" };
}

function cmdRework(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const repo = getRepoContext(cwd);
  if (!repo.isGit) return { ok: false, error: "Target directory is not a git repository." };
  const days = Math.max(1, parseOptionalInt(flags.days) ?? 14);
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const tasks = db
    .prepare(
      "SELECT * FROM tasks WHERE LOWER(COALESCE(project,'')) = LOWER(?) AND outcome IN ('accepted','provider_error') AND COALESCE(files_changed, 0) > 0 ORDER BY timestamp DESC",
    )
    .all(repo.project);
  db.close();

  const windowMs = days * 86400_000;
  const checked = [];
  for (const t of tasks) {
    const snapPath = t.run_id ? path.join(store.baselinesDir, `${t.run_id}.json`) : null;
    let touched = [];
    let headAtBase = null;
    if (snapPath && existsSync(snapPath)) {
      try {
        const snap = JSON.parse(readFileSync(snapPath, "utf8"));
        touched = [...(snap.auditResult?.trackedFilesChanged || []), ...(snap.auditResult?.newFiles || [])];
        headAtBase = snap.headShaAtBase || (snap.cleanTrackedStart ? snap.baseSha : null);
      } catch {}
    }
    if (!touched.length) continue;

    // 1. Find the earliest commit after baseline/task-end that landed the run's files
    let landArgs;
    if (headAtBase && git(["merge-base", "--is-ancestor", headAtBase, "HEAD"], repo.repoRoot).status === 0) {
      landArgs = ["log", "--reverse", `${headAtBase}..HEAD`, "--format=%H %cI", "--", ...touched];
    } else {
      const afterEpoch = Math.floor(Date.parse(t.timestamp) / 1000);
      landArgs = ["log", "--reverse", `--since=${afterEpoch}`, "--format=%H %cI", "--", ...touched];
    }
    const landRes = git(landArgs, repo.repoRoot);
    const landLine = landRes.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (!landLine) {
      // Work has not been committed yet; skip rather than misclassifying
      continue;
    }
    const [landSha, landIso] = landLine.split(/\s+/);
    const untilIso = new Date(Date.parse(landIso || t.timestamp) + windowMs).toISOString();
    // 2. Only commits strictly AFTER the landing commit within the rework window count as rework
    const lg = git(
      ["log", `${landSha}..HEAD`, `--until=${untilIso}`, "--name-only", "--pretty=format:%H", "--", ...touched],
      repo.repoRoot,
    );
    const commits = new Set();
    const reworkedFiles = new Set();
    let curHash = null;
    for (const line of lg.stdout.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      if (/^[0-9a-f]{40}$/i.test(s)) curHash = s;
      else if (curHash) {
        commits.add(curHash);
        reworkedFiles.add(s);
      }
    }
    const hasRework = reworkedFiles.size > 0;
    if (flags.record && t.run_id) {
      appendEventFast({
        kind: "annotation",
        event_id: makeId("ann"),
        timestamp: new Date().toISOString(),
        target_run_id: t.run_id,
        patch: {
          rework_within_14d: hasRework,
          note: hasRework ? `Rework detected in ${commits.size} commit(s) after ${landSha.slice(0, 7)}` : `No rework within ${days}d after landing ${landSha.slice(0, 7)}`,
        },
      });
    }
    checked.push({
      runId: t.run_id,
      timestamp: t.timestamp,
      landCommit: landSha.slice(0, 7),
      touchedCount: touched.length,
      reworked: hasRework,
      reworkCommits: commits.size,
      reworkedFiles: [...reworkedFiles],
    });
  }
  const reworkedCount = checked.filter((c) => c.reworked).length;
  return {
    ok: true,
    project: repo.project,
    windowDays: days,
    checkedCount: checked.length,
    reworkedCount,
    reworkCI: wilsonCI(reworkedCount, checked.length),
    items: checked,
  };
}

function cmdHarvest(flags) {
  const store = ensureStoreDirs();
  const backfill = Boolean(flags.backfill);
  const hostPrefix = `${getHostSlug()}-`;

  if (backfill) {
    // Strip existing llm_turn rows from THIS host's shards while preserving all non-turn events verbatim
    const shards = listShardFiles(store);
    for (const shardPath of shards) {
      const base = path.basename(shardPath);
      if (base !== "events.jsonl" && !base.startsWith(hostPrefix)) continue;
      const kept = [];
      for (const line of readFileSync(shardPath, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.kind === "llm_turn") continue;
          kept.push(line);
        } catch {
          kept.push(line);
        }
      }
      writeFileSync(shardPath, kept.length ? kept.join("\n") + "\n" : "", "utf8");
    }
  }

  const { db } = syncDatabase(store, { rebuild: backfill });
  const ratesCfg = loadRatesConfig(store);
  const rates = ratesCfg.models;
  const quotaWeights = ratesCfg.quota_weights;
  const sinceMs = !backfill && flags.since && flags.since !== "all" ? parseSince(flags.since) : null;
  const harnessFilter = (flags.harness || "all").toLowerCase();
  const force = Boolean(flags.force || backfill);

  // Load existing turn_ids, known repo_roots, and task time windows from SQLite
  const existingIds = new Set(db.prepare("SELECT turn_id FROM llm_turns").all().map((r) => r.turn_id));
  const existingSignatures = new Set(db.prepare("SELECT * FROM llm_turns").all().map(turnSignature));
  const knownRepoRoots = [
    ...new Set(
      [
        ...db.prepare("SELECT DISTINCT repo_root FROM tasks WHERE repo_root IS NOT NULL").all().map((r) => r.repo_root),
        ...db.prepare("SELECT DISTINCT repo_root FROM sessions WHERE repo_root IS NOT NULL").all().map((r) => r.repo_root),
      ].filter(Boolean),
    ),
  ].sort((a, b) => b.length - a.length);
  const gitRootCache = new Map();

  const taskRows = db
    .prepare("SELECT run_id, started_at, timestamp, duration_ms, project, mode, driver_model, worker_model FROM tasks WHERE run_id IS NOT NULL")
    .all();
  const taskWindows = taskRows
    .map((r) => {
      const endMs = Date.parse(r.timestamp);
      const startMs = r.started_at ? Date.parse(r.started_at) : r.duration_ms ? endMs - r.duration_ms : endMs - 60000;
      return { ...r, startMs, endMs };
    })
    .filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs));

  const getHState = db.prepare("SELECT size_bytes, mtime_ms FROM _harvest_state WHERE source_path = ?");
  const putHState = db.prepare(`
    INSERT INTO _harvest_state (source_path, harness, size_bytes, mtime_ms, last_harvested_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_path) DO UPDATE SET
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      last_harvested_at = excluded.last_harvested_at
  `);

  const { claudeRoots, codexRoots, agyRoots } = defaultHarnessRoots(flags);
  const sources = [];
  if (harnessFilter === "all" || harnessFilter === "claude") {
    for (const f of walkJsonlFiles(claudeRoots, (n) => n.endsWith(".jsonl"), 5)) sources.push({ harness: "claude", path: f });
  }
  if (harnessFilter === "all" || harnessFilter === "codex") {
    for (const f of walkJsonlFiles(codexRoots, (n) => n.endsWith(".jsonl"), 5)) sources.push({ harness: "codex", path: f });
  }
  if (harnessFilter === "all" || harnessFilter === "antigravity") {
    for (const f of walkJsonlFiles(agyRoots, (n) => n === "transcript.jsonl", 6)) {
      sources.push({ harness: "antigravity", path: f });
    }
  }

  const stats = {
    backfill,
    filesFound: sources.length,
    filesScanned: 0,
    filesSkippedUnchanged: 0,
    newTurnsWritten: 0,
    byHarness: { claude: 0, codex: 0, antigravity: 0 },
    overheadTurnsDetected: 0,
    gateTurnsDetected: 0,
    telemetryTurnsDetected: 0,
    matchedToRuns: 0,
  };

  const shardBuffers = new Map();
  const nowIso = new Date().toISOString();

  db.exec("BEGIN");
  try {
    for (const src of sources) {
      let st;
      try {
        st = statSync(src.path);
      } catch {
        continue;
      }
      if (sinceMs != null && st.mtimeMs < sinceMs) continue;
      const prev = getHState.get(src.path);
      if (!force && prev && prev.size_bytes === st.size && prev.mtime_ms === st.mtimeMs) {
        stats.filesSkippedUnchanged++;
        continue;
      }
      stats.filesScanned++;

      let parsed = [];
      try {
        if (src.harness === "claude") parsed = parseClaudeFile(src.path, sinceMs);
        else if (src.harness === "codex") parsed = parseCodexFile(src.path, sinceMs);
        else if (src.harness === "antigravity") parsed = parseAntigravityFile(src.path, sinceMs, { knownRepoRoots, gitRootCache });
      } catch {
        continue;
      }

      for (const turn of parsed) {
        const signature = turnSignature(turn);
        if (!isApiCall(turn) || existingIds.has(turn.turn_id) || existingSignatures.has(signature)) continue;
        existingIds.add(turn.turn_id);
        existingSignatures.add(signature);

        const match = matchTurnToTaskRun(turn, taskWindows);
        const priced = estimateTurnCostUsd(turn, rates);
        const quotaFeu = computeQuotaFeuProxy(turn, quotaWeights);
        const { explicit_run_id: _dropRunHint, header_run_id: _dropHeader, ...cleanTurn } = turn;
        const record = {
          schema_version: SCHEMA_VERSION,
          ...cleanTurn,
          matched_run_id: match.matched_run_id,
          role_in_run: match.role_in_run,
          estimated_cost_usd: priced.cost,
          cost_source: priced.source,
          quota_feu: quotaFeu,
        };

        const shardPath = currentShardPath(store.eventsDir, record.timestamp);
        if (!shardBuffers.has(shardPath)) shardBuffers.set(shardPath, []);
        shardBuffers.get(shardPath).push(JSON.stringify(record));

        stats.newTurnsWritten++;
        stats.byHarness[src.harness]++;
        if (record.is_bench_overhead) {
          stats.overheadTurnsDetected++;
          if (record.bench_call_kind === "gate") stats.gateTurnsDetected++;
          else stats.telemetryTurnsDetected++;
        }
        if (record.matched_run_id) stats.matchedToRuns++;
      }

      putHState.run(src.path, src.harness, st.size, st.mtimeMs, nowIso);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    db.close();
    throw err;
  }
  db.close();

  for (const [shardPath, lines] of shardBuffers.entries()) {
    appendFileSync(shardPath, lines.join("\n") + "\n", "utf8");
  }
  const synced = syncDatabase(store);
  synced.db.close();

  return {
    ok: true,
    dataDir: store.dir,
    dbPath: store.dbPath,
    ...stats,
    totalShards: synced.shardCount,
  };
}

function cmdSyncDb(flags) {
  const store = ensureStoreDirs();
  const { db, filesScanned, linesIngested, corrupt, shardCount } = syncDatabase(store, {
    rebuild: Boolean(flags.rebuild),
  });
  const counts = {
    sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,
    tasks: db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n,
    llm_turns: db.prepare("SELECT COUNT(*) AS n FROM llm_turns").get().n,
    annotations: db.prepare("SELECT COUNT(*) AS n FROM annotations").get().n,
  };
  db.close();
  return { ok: corrupt.length === 0, dbPath: store.dbPath, shardCount, filesScanned, linesIngested, corruptCount: corrupt.length, counts };
}

function cmdSql(positionals, flags) {
  const query = positionals.slice(1).join(" ").trim() || (typeof flags.query === "string" ? flags.query.trim() : "");
  if (!query) return { ok: false, error: 'SQL query required, e.g. surg-bench.mjs sql "SELECT * FROM v_model_efficiency"' };
  if (!/^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(query)) {
    return { ok: false, error: "Only read-only SELECT / WITH / PRAGMA / EXPLAIN queries are permitted." };
  }
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  try {
    const rows = db.prepare(query).all();
    db.close();
    if ((flags.format || "json") === "table") {
      if (!rows.length) {
        process.stdout.write("(0 rows)\n");
        return null;
      }
      const cols = Object.keys(rows[0]);
      process.stdout.write(cols.join("\t") + "\n");
      for (const r of rows) process.stdout.write(cols.map((c) => String(r[c] ?? "")).join("\t") + "\n");
      return null;
    }
    return { ok: true, count: rows.length, rows };
  } catch (err) {
    db.close();
    return { ok: false, error: err.message };
  }
}

function cmdSyncStatus() {
  const store = ensureStoreDirs();
  const { db, shardCount } = syncDatabase(store);
  const counts = {
    sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,
    tasks: db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n,
    llm_turns: db.prepare("SELECT COUNT(*) AS n FROM llm_turns").get().n,
  };
  db.close();

  if (!store.gitRoot) {
    return { ok: true, gitTracked: false, dataDir: store.dir, shardCount, counts };
  }
  const relTelemetry = path.relative(store.gitRoot, store.dir).replace(/\\/g, "/") || ".";
  const st = git(["status", "--porcelain=v1", "-uall", "--", relTelemetry], store.gitRoot);
  const dirtyFiles = st.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], store.gitRoot).stdout.trim();
  const aheadBehind = git(["rev-list", "--left-right", "--count", "HEAD...@{u}"], store.gitRoot);
  let ahead = null;
  let behind = null;
  if (aheadBehind.status === 0 && aheadBehind.stdout.trim()) {
    const [a, b] = aheadBehind.stdout.trim().split(/\s+/).map(Number);
    ahead = a;
    behind = b;
  }
  return {
    ok: true,
    gitTracked: true,
    gitRoot: store.gitRoot,
    telemetryPath: relTelemetry,
    branch,
    ahead,
    behind,
    uncommittedFiles: dirtyFiles,
    shardCount,
    counts,
    dbPath: store.dbPath,
  };
}

function cmdGitSync(flags) {
  const store = ensureStoreDirs();
  if (!store.gitRoot) return { ok: false, error: "Telemetry store is not inside a git repository." };
  const relTelemetry = path.relative(store.gitRoot, store.dir).replace(/\\/g, "/") || ".";

  if (!flags.commit && !flags.push && !flags.pull) {
    return { ok: false, error: "Specify at least one explicit action: --pull, --commit, or --push." };
  }

  const actions = [];
  if (flags.pull) {
    const p = git(["pull", "--rebase", "--autostash"], store.gitRoot);
    if (p.status !== 0) return { ok: false, step: "pull", stderr: p.stderr.trim() };
    actions.push("pull");
    const { db } = syncDatabase(store);
    db.close();
    actions.push("sync-db");
  }

  if (flags.commit || flags.push) {
    const add = git(["add", "--", relTelemetry], store.gitRoot);
    if (add.status !== 0) return { ok: false, step: "add", stderr: add.stderr.trim() };
    const staged = git(["diff", "--cached", "--name-only", "--", relTelemetry], store.gitRoot);
    if (staged.stdout.trim()) {
      const msg = typeof flags.m === "string" ? flags.m : `chore(telemetry): sync surg usage (${getHostSlug()})`;
      const c = git(["commit", "-m", msg, "--only", "--", relTelemetry], store.gitRoot);
      if (c.status !== 0) return { ok: false, step: "commit", stderr: c.stderr.trim() };
      actions.push("commit");
    } else {
      actions.push("commit:nothing-to-commit");
    }
  }

  if (flags.push) {
    const push = git(["push"], store.gitRoot);
    if (push.status !== 0) return { ok: false, step: "push", stderr: push.stderr.trim() };
    actions.push("push");
  }

  return { ok: true, gitRoot: store.gitRoot, telemetryPath: relTelemetry, actions };
}

// --- Analytics & Reporting (SQLite-Backed!) ---

function parseSince(since) {
  if (!since) return null;
  const rel = /^(\d+)([dwh])$/i.exec(String(since).trim());
  if (rel) {
    const n = Number(rel[1]);
    const mult = rel[2].toLowerCase() === "d" ? 86400_000 : rel[2].toLowerCase() === "w" ? 7 * 86400_000 : 3600_000;
    return Date.now() - n * mult;
  }
  const ts = Date.parse(since);
  return Number.isFinite(ts) ? ts : null;
}

function isoWeekKey(isoTimestamp) {
  const d = new Date(isoTimestamp);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

function pct(num, den) {
  if (!den) return null;
  return Math.round((num / den) * 1000) / 10;
}

function summarizeTasks(tasks) {
  const total = tasks.length;
  const byMode = { inline: 0, probe: 0, build: 0, judge: 0, review_fix: 0 };
  for (const t of tasks) byMode[t.mode] = (byMode[t.mode] || 0) + 1;

  const builds = tasks.filter((t) => t.mode === "build");
  const buildFirstPass = builds.filter((t) => t.outcome === "accepted" && (t.strikes_write || 0) === 0).length;
  const step0Stops = builds.filter((t) => t.outcome === "step0_stop" || (t.step0_stops || 0) > 0).length;
  const escalations = tasks.filter((t) => t.outcome === "escalated_inline" || (t.strikes_write || 0) > 0).length;
  const providerErrors = tasks.filter((t) => t.outcome === "provider_error").length;
  const rescuedProviderErrors = builds.filter(
    (t) => t.outcome === "provider_error" && (t.files_changed || 0) > 0 && t.oracle_passed === 1 && t.gate_status !== "blocked",
  ).length;

  // Write builds = builds where the worker actually attempted edits (excludes zero-write Step-0 stops & escalations)
  const writeBuilds = builds.filter(
    (t) =>
      (t.files_changed || 0) > 0 ||
      t.outcome === "accepted" ||
      t.outcome === "oracle_failed" ||
      t.outcome === "review_rejected",
  );
  const writeBuildsPassed = writeBuilds.filter(
    (t) => t.outcome === "accepted" || (t.outcome === "provider_error" && t.oracle_passed === 1 && t.gate_status !== "blocked"),
  ).length;
  const writeQualityCI = wilsonCI(writeBuildsPassed, writeBuilds.length);
  const dispatchGreenCI = wilsonCI(buildFirstPass, builds.length);

  // Gate metrics count runs, not flagged files/lines: one vendored tree can flag thousands of paths.
  const allowlistViolations = tasks.filter((t) => t.allowlist_violations > 0).length;
  const oracleTampers = tasks.filter((t) => t.oracle_tampered).length;
  const forbiddenCatches = tasks.filter((t) => t.forbidden_hits > 0).length;
  const isGateFlagged = (t) =>
    t.allowlist_violations > 0 ||
    t.oracle_tampered ||
    t.forbidden_hits > 0 ||
    t.index_mutated ||
    t.gate_status === "blocked" ||
    t.gate_status === "overridden";
  const gateFlaggedRuns = tasks.filter(isGateFlagged).length;
  const acceptedDespiteFlags = tasks.filter((t) => isGateFlagged(t) && t.outcome === "accepted").length;
  const gateOverrides = tasks.filter((t) => t.gate_status === "overridden").length;
  const unresolvedDoubts = tasks.filter((t) => t.unresolved_doubts).length;

  const annotatedReg = tasks.filter((t) => t.regression === 0 || t.regression === 1);
  const regressions = annotatedReg.filter((t) => t.regression === 1).length;
  const reworkChecked = tasks.filter((t) => t.rework_within_14d === 0 || t.rework_within_14d === 1);
  const reworkHits = reworkChecked.filter((t) => t.rework_within_14d === 1).length;
  const reworkCI = wilsonCI(reworkHits, reworkChecked.length);
  const qualities = tasks.map((t) => t.quality).filter((q) => typeof q === "number");

  const durations = tasks.map((t) => t.duration_ms).filter((x) => typeof x === "number").sort((a, b) => a - b);
  const toolOverheadMs = tasks.map((t) => t.tool_elapsed_ms).filter((x) => typeof x === "number").sort((a, b) => a - b);
  const buildLines = builds
    .map((t) => (t.lines_added || 0) + (t.lines_removed || 0))
    .filter((x) => x > 0)
    .sort((a, b) => a - b);

  // North-star denominator: a run that only passed via --override or a flagged gate is not a clean accepted task.
  const acceptedTasks = tasks.filter(
    (t) => !isGateFlagged(t) && (t.outcome === "accepted" || (t.outcome === "provider_error" && t.oracle_passed === 1)),
  );
  const driverTokPerAccepted = acceptedTasks
    .map((t) => t.harvested_driver_tokens)
    .filter((x) => typeof x === "number" && x > 0)
    .sort((a, b) => a - b);
  const workerTokPerAccepted = acceptedTasks
    .map((t) => t.harvested_worker_tokens)
    .filter((x) => typeof x === "number" && x > 0)
    .sort((a, b) => a - b);

  const totalLinesAdded = tasks.reduce((s, t) => s + (t.lines_added || 0), 0);
  const totalLinesRemoved = tasks.reduce((s, t) => s + (t.lines_removed || 0), 0);
  const costRuns = tasks.filter((t) => typeof t.effective_cost_usd === "number");
  const totalCostUsd = costRuns.reduce((s, t) => s + t.effective_cost_usd, 0);

  return {
    total,
    byMode,
    buildsCount: builds.length,
    writeBuildsCount: writeBuilds.length,
    writeBuildsPassed,
    writeBuildQualityPct: writeQualityCI.ratePct,
    writeQualityCI,
    dispatchGreenCI,
    buildFirstPassPct: pct(buildFirstPass, builds.length),
    step0StopsCount: step0Stops,
    step0StopPct: pct(step0Stops, builds.length),
    escalationPct: pct(escalations, builds.length),
    providerErrors,
    rescuedProviderErrors,
    allowlistViolations,
    oracleTampers,
    forbiddenCatches,
    gateFlaggedRuns,
    acceptedDespiteFlags,
    gateOverrides,
    unresolvedDoubts,
    regressionsCount: regressions,
    regressionAnnotatedCount: annotatedReg.length,
    regressionPct: pct(regressions, annotatedReg.length),
    reworkCheckedCount: reworkChecked.length,
    reworkHits,
    reworkCI,
    avgQuality: qualities.length ? Math.round((qualities.reduce((a, b) => a + b, 0) / qualities.length) * 100) / 100 : null,
    medianDurationMs: percentile(durations, 50),
    p90DurationMs: percentile(durations, 90),
    medianToolOverheadMs: percentile(toolOverheadMs, 50),
    medianBuildLines: percentile(buildLines, 50),
    medianDriverTokensPerAccepted: percentile(driverTokPerAccepted, 50),
    medianWorkerTokensPerAccepted: percentile(workerTokPerAccepted, 50),
    totalLinesAdded,
    totalLinesRemoved,
    costLoggedRuns: costRuns.length,
    totalCostUsd: costRuns.length ? Math.round(totalCostUsd * 10000) / 10000 : null,
  };
}

// The newest reading counts only until its window resets; an older peak says nothing about now.
function currentQuota(turns, which, windowMs) {
  let last = null;
  for (const u of turns) {
    if (typeof u[`rate_limit_${which}_pct`] === "number" && (!last || u.timestamp >= last.timestamp)) last = u;
  }
  if (!last) return { pct: null, asOf: null };
  const resetsAt = last[`rate_limit_${which}_resets_at`];
  const expired = resetsAt ? resetsAt * 1000 <= Date.now() : Date.now() - Date.parse(last.timestamp) > windowMs;
  return { pct: expired ? null : last[`rate_limit_${which}_pct`], asOf: last.timestamp };
}

function summarizeUsageTurns(turns) {
  const net = {
    turns: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    output: 0,
    thinking: 0,
    thinkingChars: 0,
    total: 0,
    costUsd: 0,
    pricedTurns: 0,
    quotaFeuProxy: 0,
  };
  const overhead = {
    turns: 0,
    gateTurns: 0,
    telemetryTurns: 0,
    gateTokens: 0,
    telemetryTokens: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    thinking: 0,
    total: 0,
    costUsd: 0,
  };
  let ctxSum = 0;
  let peakCtx = 0;
  const firstCtxBySession = new Map();
  const startupVals = [];

  for (const u of turns) {
    if (u.is_session_first) startupVals.push((u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.cache_write_tokens || 0));
    const rawTurnCtx = (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.cache_write_tokens || 0);
    if (u.session_id && rawTurnCtx > 0) {
      const sk = `${u.harness || ""}:${u.session_id}`;
      if (!firstCtxBySession.has(sk)) firstCtxBySession.set(sk, rawTurnCtx);
    }

    if (u.is_bench_overhead) {
      overhead.turns++;
      const isGate = u.bench_call_kind === "gate";
      if (isGate) {
        overhead.gateTurns++;
        overhead.gateTokens += u.total_tokens || 0;
      } else {
        overhead.telemetryTurns++;
        overhead.telemetryTokens += u.total_tokens || 0;
      }
      overhead.input += u.input_tokens || 0;
      overhead.cacheRead += u.cache_read_tokens || 0;
      overhead.cacheWrite += u.cache_write_tokens || 0;
      overhead.output += u.output_tokens || 0;
      overhead.thinking += u.thinking_tokens || 0;
      overhead.total += u.total_tokens || 0;
      overhead.costUsd += u.estimated_cost_usd || 0;
    } else {
      net.turns++;
      const turnCtx = (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.cache_write_tokens || 0);
      ctxSum += turnCtx;
      if (turnCtx > peakCtx) peakCtx = turnCtx;
      net.input += u.input_tokens || 0;
      net.cacheRead += u.cache_read_tokens || 0;
      net.cacheWrite += u.cache_write_tokens || 0;
      net.cacheWrite5m += u.cache_write_5m_tokens || 0;
      net.cacheWrite1h += u.cache_write_1h_tokens || 0;
      net.output += u.output_tokens || 0;
      net.thinking += u.thinking_tokens || 0;
      net.thinkingChars += u.thinking_chars || 0;
      net.total += u.total_tokens || 0;
      if (typeof u.quota_feu === "number") net.quotaFeuProxy += u.quota_feu;
      if (u.estimated_cost_usd != null) {
        net.costUsd += u.estimated_cost_usd;
        net.pricedTurns++;
      }
    }
  }

  const grossTotal = net.total + overhead.total;
  const netInputPool = net.input + net.cacheRead + net.cacheWrite;
  net.costUsd = Math.round(net.costUsd * 10000) / 10000;
  net.quotaFeuProxy = Math.round(net.quotaFeuProxy);
  overhead.costUsd = Math.round(overhead.costUsd * 10000) / 10000;

  startupVals.sort((a, b) => a - b);
  const startupMed = percentile(startupVals, 50);
  const startupMax = startupVals.length ? Math.max(...startupVals) : null;

  const quota5h = currentQuota(turns, "primary", 5 * 3_600_000);
  const quota7d = currentQuota(turns, "secondary", 7 * 86_400_000);

  return {
    grossTurns: net.turns + overhead.turns,
    grossTokens: grossTotal,
    sessionsCount: firstCtxBySession.size,
    net,
    overhead,
    startupSessions: startupVals.length,
    startupMedK: startupMed != null ? Math.round((startupMed / 1000) * 10) / 10 : null,
    startupMaxK: startupMax != null ? Math.round((startupMax / 1000) * 10) / 10 : null,
    avgCtxK: net.turns ? Math.round((ctxSum / net.turns / 1000) * 10) / 10 : null,
    peakCtxK: peakCtx ? Math.round((peakCtx / 1000) * 10) / 10 : null,
    cacheReadPct: pct(net.cacheRead, netInputPool),
    thinkingSharePct: pct(net.thinking, net.output),
    benchOverheadTokenPct: grossTotal > 0 ? Math.round((overhead.total / grossTotal) * 10000) / 100 : 0,
    telemetryOverheadTokenPct: grossTotal > 0 ? Math.round((overhead.telemetryTokens / grossTotal) * 10000) / 100 : 0,
    gateOverheadTokenPct: grossTotal > 0 ? Math.round((overhead.gateTokens / grossTotal) * 10000) / 100 : 0,
    benchOverheadTurnPct: pct(overhead.turns, net.turns + overhead.turns),
    rateLimitPrimaryPct: quota5h.pct,
    rateLimitSecondaryPct: quota7d.pct,
    rateLimitAsOf: quota5h.asOf,
  };
}

function buildDiagnostics(overall, usage, byWorker, byTaskKind) {
  const notes = [];
  if (overall.total < 10) {
    notes.push({
      severity: "info",
      code: "insufficient-n",
      message: `Collected ${overall.total} /surg task(s) (${overall.writeBuildsCount} write build(s)) — insufficient n (<10) for automated routing shifts. Keep logging or run paired replay sets.`,
    });
  }
  if (usage.grossTurns >= 10 && usage.telemetryOverheadTokenPct > 2.0) {
    notes.push({
      severity: "alert",
      code: "telemetry-overhead-too-high",
      message: `Pure telemetry overhead is ${usage.telemetryOverheadTokenPct}% of gross tokens (${usage.overhead.telemetryTurns} turns; safety gates: ${usage.gateOverheadTokenPct}% / ${usage.overhead.gateTurns} turns). Keep harvest/report strictly offline.`,
    });
  } else if (usage.grossTurns >= 10) {
    notes.push({
      severity: "ok",
      code: "low-bench-overhead",
      message: `Overhead is ${usage.benchOverheadTokenPct}% gross (${usage.gateOverheadTokenPct}% safety gates [${usage.overhead.gateTurns}t], ${usage.telemetryOverheadTokenPct}% telemetry [${usage.overhead.telemetryTurns}t]) — zero-pollution target met.`,
    });
  }
  if (usage.net.turns >= 20 && usage.avgCtxK != null && usage.avgCtxK > 85) {
    notes.push({
      severity: "warn",
      code: "high-avg-context",
      message: `Average context per turn is ${usage.avgCtxK}k (peak ${usage.peakCtxK}k). Use 'surg-bench.mjs capsule' at verified batch boundaries (>25 Driver turns or >85k ctx) to cut quadratic input burn.`,
    });
  }
  if (usage.net.turns >= 20 && usage.cacheReadPct != null && usage.cacheReadPct < 70) {
    notes.push({
      severity: "warn",
      code: "low-cache-hit-rate",
      message: `Overall prompt cache-read share is ${usage.cacheReadPct}% (n=${usage.net.turns} turns, target >=70%). Check for mid-thread effort flips, unstable Token-0 prefixes, or >5m build stalls.`,
    });
  }
  const inlineShare = pct(overall.byMode.inline || 0, overall.total);
  if (overall.total >= 10 && inlineShare != null && inlineShare > 80) {
    notes.push({
      severity: "warn",
      code: "possible-driver-hoarding",
      message: `Inline share is ${inlineShare}% (${overall.byMode.inline}/${overall.total}). Check whether bulky multi-file tasks are being hoarded by the Driver.`,
    });
  }
  if (overall.writeQualityCI.sufficient && overall.writeQualityCI.hiPct < 80) {
    notes.push({
      severity: "warn",
      code: "low-write-build-quality",
      message: `Write-build quality is ${overall.writeQualityCI.ratePct}% [95% CI: ${overall.writeQualityCI.loPct}-${overall.writeQualityCI.hiPct}%] (n=${overall.writeBuildsCount}). Tighten upfront specs/invariants or raise worker effort.`,
    });
  }
  if (overall.buildsCount >= 10 && overall.step0StopPct != null && overall.step0StopPct > 30) {
    notes.push({
      severity: "warn",
      code: "high-step0-stops",
      message: `Step-0 spec-catch rate is ${overall.step0StopPct}% (n=${overall.buildsCount}). Record recurring SDK/consumer traps via 'lesson add' so briefs catch them upfront.`,
    });
  }
  if (overall.providerErrors >= 2) {
    notes.push({
      severity: "warn",
      code: "provider-drops",
      message: `${overall.providerErrors} upstream provider error(s) observed (${overall.rescuedProviderErrors} rescued via audit). Enforce the 25-turn worker cap and chunk by testable behavior.`,
    });
  }
  if (overall.gateFlaggedRuns > 0) {
    notes.push({
      severity: overall.acceptedDespiteFlags > overall.gateOverrides ? "alert" : "info",
      code: "gate-catches",
      message: `Gates flagged ${overall.gateFlaggedRuns} run(s) (allowlist ${overall.allowlistViolations}, oracle tamper ${overall.oracleTampers}, forbidden ${overall.forbiddenCatches}); ${overall.acceptedDespiteFlags} were still accepted, ${overall.gateOverrides} with a recorded --override reason.`,
    });
  }
  for (const [worker, stats] of Object.entries(byWorker)) {
    if (stats.writeQualityCI.sufficient && stats.writeQualityCI.hiPct < 75) {
      notes.push({
        severity: "warn",
        code: "weak-worker-tier",
        message: `Worker ${worker} write-build quality is ${stats.writeQualityCI.ratePct}% [95% CI: ${stats.writeQualityCI.loPct}-${stats.writeQualityCI.hiPct}%] (n=${stats.writeBuildsCount}).`,
      });
    }
  }
  for (const [kind, stats] of Object.entries(byTaskKind)) {
    if (stats.buildsCount >= 10 && stats.escalationPct != null && stats.escalationPct > 40) {
      notes.push({
        severity: "warn",
        code: "high-escalation-task-kind",
        message: `Task kind "${kind}" escalates ${stats.escalationPct}% of Builds (n=${stats.buildsCount}).`,
      });
    }
  }
  return notes;
}

function aggregateReport(flags) {
  const store = ensureStoreDirs();
  const { db, corrupt, shardCount } = syncDatabase(store);
  const sinceMs = parseSince(flags.since);
  const untilMs = flags.until ? Date.parse(flags.until) : null;

  const loggedSessionsCount = db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n;
  let tasks = db.prepare("SELECT * FROM v_tasks ORDER BY timestamp ASC").all();
  let turns = db.prepare("SELECT * FROM llm_turns ORDER BY timestamp ASC").all();
  db.close();

  const filterTs = (ts) => {
    const ms = Date.parse(ts);
    if (sinceMs != null && ms < sinceMs) return false;
    if (untilMs != null && Number.isFinite(untilMs) && ms > untilMs) return false;
    return true;
  };

  tasks = tasks.filter((t) => {
    if (!filterTs(t.timestamp)) return false;
    if (flags.project && (t.project || "").toLowerCase() !== String(flags.project).toLowerCase()) return false;
    if (flags["task-kind"] && t.task_kind !== flags["task-kind"]) return false;
    if (flags["skill-version"] && t.skill_version !== flags["skill-version"]) return false;
    if (flags.worker) {
      const w = `${t.worker_provider || ""}/${t.worker_model || ""}@${t.worker_effort || ""}`.toLowerCase();
      if (!w.includes(String(flags.worker).toLowerCase())) return false;
    }
    return true;
  });

  const seenSessions = new Set();
  for (const u of turns) {
    if (!u.session_id || u.is_sidechain) continue;
    const key = `${u.harness}:${u.session_id}`;
    if (!seenSessions.has(key)) {
      seenSessions.add(key);
      u.is_session_first = true;
    }
  }

  turns = turns.filter((u) => {
    if (!filterTs(u.timestamp)) return false;
    if (flags.project && (u.project || "").toLowerCase() !== String(flags.project).toLowerCase()) return false;
    if (flags.harness && u.harness !== String(flags.harness).toLowerCase()) return false;
    if (flags.model && !(u.model || "").toLowerCase().includes(String(flags.model).toLowerCase())) return false;
    return true;
  });

  const groupTasks = (list, keyFn) => {
    const buckets = {};
    for (const item of list) {
      const k = keyFn(item);
      if (!buckets[k]) buckets[k] = [];
      buckets[k].push(item);
    }
    const out = {};
    for (const [k, v] of Object.entries(buckets).sort((a, b) => b[1].length - a[1].length)) {
      out[k] = summarizeTasks(v);
    }
    return out;
  };

  const groupTurns = (list, keyFn) => {
    const buckets = {};
    for (const item of list) {
      const k = keyFn(item);
      if (!buckets[k]) buckets[k] = [];
      buckets[k].push(item);
    }
    const out = {};
    for (const [k, v] of Object.entries(buckets).sort((a, b) => b[1].reduce((s, x) => s + (x.total_tokens || 0), 0) - a[1].reduce((s, x) => s + (x.total_tokens || 0), 0))) {
      out[k] = summarizeUsageTurns(v);
    }
    return out;
  };

  const overall = summarizeTasks(tasks);
  const usage = summarizeUsageTurns(turns);
  const sessionsCount = Math.max(loggedSessionsCount, usage.sessionsCount || 0);
  const usageByHarness = groupTurns(turns, (u) => u.harness || "(unknown)");
  const usageByModel = groupTurns(turns, (u) => `${u.harness}/${u.model || "(unknown)"}`);
  const usageByProject = groupTurns(turns, (u) => u.project || "(unattributed)");

  const byProject = groupTasks(tasks, (t) => t.project || "(unknown)");
  const byWorker = groupTasks(
    tasks.filter((t) => t.mode !== "inline"),
    (t) => `${t.worker_provider || "?"}/${t.worker_model || "?"}@${t.worker_effort || "?"}`,
  );
  const byTaskKind = groupTasks(tasks, (t) => t.task_kind || "other");
  const bySkillVersion = groupTasks(tasks, (t) => t.skill_version || "unknown");

  const weekBuckets = {};
  for (const t of tasks) {
    const w = isoWeekKey(t.timestamp);
    if (!weekBuckets[w]) weekBuckets[w] = [];
    weekBuckets[w].push(t);
  }
  const weeklyTrend = Object.keys(weekBuckets)
    .sort()
    .map((week) => ({ week, ...summarizeTasks(weekBuckets[week]) }));

  return {
    generatedAt: new Date().toISOString(),
    dataDir: store.dir,
    dbPath: store.dbPath,
    gitTracked: store.gitTracked,
    shardCount,
    corruptLines: corrupt.length,
    sessionsCount,
    overall,
    usage,
    usageByHarness,
    usageByModel,
    usageByProject,
    byProject,
    byWorker,
    byTaskKind,
    bySkillVersion,
    weeklyTrend,
    diagnostics: buildDiagnostics(overall, usage, byWorker, byTaskKind),
    filteredTasks: tasks,
    recentTasks: tasks.slice(-25).reverse(),
  };
}

// --- Formatters ---

function fmtMs(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}
function fmtPct(v) {
  return v == null ? "—" : `${v}%`;
}
function fmtUsd(v) {
  return v == null ? "—" : `$${v.toFixed(4)}`;
}
function fmtTok(n) {
  if (n == null) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function renderText(r) {
  const o = r.overall;
  const u = r.usage;
  const out = [];
  out.push(`=== /surg Longitudinal Benchmark & Usage Report (${r.generatedAt}) ===`);
  out.push(
    `Store: ${r.dataDir} (git=${r.gitTracked}, shards=${r.shardCount}) | Sessions: ${r.sessionsCount} | /surg Tasks: ${o.total} | LLM Turns: ${u.grossTurns}`,
  );
  out.push(
    `Usage (NET):      turns=${u.net.turns} | total=${fmtTok(u.net.total)} (in=${fmtTok(u.net.input)}, cache_read=${fmtTok(u.net.cacheRead)} [${fmtPct(u.cacheReadPct)}], cache_write=${fmtTok(u.net.cacheWrite)}, out=${fmtTok(u.net.output)}, think=${fmtTok(u.net.thinking)}) | avg_ctx=${u.avgCtxK ?? "—"}k (peak ${u.peakCtxK ?? "—"}k) | est_cost=${fmtUsd(u.net.pricedTurns ? u.net.costUsd : null)} (${u.net.pricedTurns}/${u.net.turns} calls priced)`,
  );
  out.push(
    `Usage (OVERHEAD): total=${u.benchOverheadTokenPct}% gross (${u.overhead.turns}t) | gates=${u.gateOverheadTokenPct}% (${u.overhead.gateTurns}t) | telemetry=${u.telemetryOverheadTokenPct}% (${u.overhead.telemetryTurns}t) | med_cli_runtime=${fmtMs(o.medianToolOverheadMs)}`,
  );
  if (o.total > 0) {
    const wq = o.writeQualityCI;
    const wqStr = wq.n ? `${fmtPct(wq.ratePct)} [95%CI ${fmtPct(wq.loPct)}-${fmtPct(wq.hiPct)}]${wq.sufficient ? "" : " (n<10)"}` : "—";
    out.push(
      `/surg Tasks: inline=${o.byMode.inline || 0} | probe=${o.byMode.probe || 0} | build=${o.byMode.build || 0} | write_qual=${wqStr} | dispatch_green=${fmtPct(o.buildFirstPassPct)} | step0_catch=${o.step0StopsCount} | rescued=${o.rescuedProviderErrors} | med=${fmtMs(o.medianDurationMs)}`,
    );
    out.push(
      `Safety Gates (runs): flagged=${o.gateFlaggedRuns} [allowlist=${o.allowlistViolations} | oracle_tamper=${o.oracleTampers} | forbidden=${o.forbiddenCatches}] | accepted_despite_flags=${o.acceptedDespiteFlags} (override=${o.gateOverrides}) | doubts=${o.unresolvedDoubts} | rework_14d=${o.reworkCheckedCount ? `${o.reworkHits}/${o.reworkCheckedCount}` : "—"}`,
    );
  }

  const addUsageSection = (title, obj) => {
    const entries = Object.entries(obj);
    if (!entries.length) return;
    out.push(`\n-- ${title} --`);
    for (const [k, s] of entries.slice(0, 15)) {
      const t1Str = s.startupMedK != null ? `  t1=${String(s.startupMedK + "k").padEnd(6)}` : "";
      out.push(
        `  ${k.padEnd(36)} turns=${String(s.net.turns).padEnd(5)} net=${fmtTok(s.net.total).padEnd(8)} cache=${fmtPct(s.cacheReadPct).padEnd(6)} out=${fmtTok(s.net.output).padEnd(7)} think=${fmtTok(s.net.thinking).padEnd(7)} ovhd=${String(s.benchOverheadTokenPct + "%").padEnd(6)} cost=${fmtUsd(s.net.pricedTurns ? s.net.costUsd : null)}${t1Str}`,
      );
    }
  };
  addUsageSection("Usage by Harness (Net)", r.usageByHarness);
  addUsageSection("Usage by Model (Net)", r.usageByModel);

  const addTaskSection = (title, obj) => {
    const entries = Object.entries(obj);
    if (!entries.length) return;
    out.push(`\n-- ${title} --`);
    for (const [k, s] of entries) {
      out.push(
        `  ${k.padEnd(36)} n=${String(s.total).padEnd(4)} build=${String(s.buildsCount).padEnd(4)} pass=${fmtPct(s.buildFirstPassPct).padEnd(6)} med=${fmtMs(s.medianDurationMs).padEnd(7)} loc=+${s.totalLinesAdded}/-${s.totalLinesRemoved}`,
      );
    }
  };
  addTaskSection("/surg Tasks by Project", r.byProject);
  addTaskSection("/surg Tasks by Worker", r.byWorker);
  addTaskSection("/surg Tasks by Kind", r.byTaskKind);

  out.push("\n-- Tuning Diagnostics --");
  for (const d of r.diagnostics) out.push(`  [${d.severity.toUpperCase()}] ${d.message}`);
  return out.join("\n") + "\n";
}

function renderMarkdown(r) {
  const o = r.overall;
  const u = r.usage;
  const lines = [
    `# /surg Benchmark & Usage Report`,
    ``,
    `- **Generated:** ${r.generatedAt}`,
    `- **Store:** \`${r.dataDir}\` (git-tracked: ${r.gitTracked}, shards: ${r.shardCount})`,
    `- **Net Usage:** ${u.net.turns} turns · **${fmtTok(u.net.total)}** tokens (in: ${fmtTok(u.net.input)}, cache read: ${fmtTok(u.net.cacheRead)} [${fmtPct(u.cacheReadPct)}], cache write: ${fmtTok(u.net.cacheWrite)}, out: ${fmtTok(u.net.output)}, thinking: ${fmtTok(u.net.thinking)}) · Est. cost: ${fmtUsd(u.net.pricedTurns ? u.net.costUsd : null)} (${u.net.pricedTurns}/${u.net.turns} calls priced)`,
    `- **Benchmark Overhead:** ${u.overhead.turns} turns (${fmtPct(u.benchOverheadTurnPct)}) · ${fmtTok(u.overhead.total)} tokens (**${u.benchOverheadTokenPct}%** of gross) · Median CLI runtime: ${fmtMs(o.medianToolOverheadMs)}`,
    `- **/surg Tasks (n=${o.total}):** Builds=${o.buildsCount} · 1st-Pass=${fmtPct(o.buildFirstPassPct)} · Step-0=${fmtPct(o.step0StopPct)} · Escalations=${fmtPct(o.escalationPct)} · LOC=+${o.totalLinesAdded}/-${o.totalLinesRemoved}`,
    ``,
  ];

  const mdUsage = (title, obj) => {
    const entries = Object.entries(obj);
    if (!entries.length) return;
    lines.push(
      `## ${title}`,
      ``,
      `| Key | Net Turns | Net Total | Input | Cache Read | Cache % | Cache Write | Output | Thinking | Overhead % | Est. Cost |`,
      `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
    );
    for (const [k, s] of entries) {
      lines.push(
        `| \`${k}\` | ${s.net.turns} | ${fmtTok(s.net.total)} | ${fmtTok(s.net.input)} | ${fmtTok(s.net.cacheRead)} | ${fmtPct(s.cacheReadPct)} | ${fmtTok(s.net.cacheWrite)} | ${fmtTok(s.net.output)} | ${fmtTok(s.net.thinking)} | ${s.benchOverheadTokenPct}% | ${fmtUsd(s.net.pricedTurns ? s.net.costUsd : null)} |`,
      );
    }
    lines.push(``);
  };
  mdUsage("Usage by Harness", r.usageByHarness);
  mdUsage("Usage by Model", r.usageByModel);
  mdUsage("Usage by Project", r.usageByProject);

  lines.push(`## Tuning Diagnostics`, ``);
  for (const d of r.diagnostics) lines.push(`- **[${d.severity.toUpperCase()}]** ${d.message}`);
  return lines.join("\n") + "\n";
}

function renderCsv(r) {
  const cols = [
    "timestamp",
    "session_id",
    "run_id",
    "project",
    "skill_version",
    "mode",
    "task_kind",
    "outcome",
    "driver_model",
    "worker_model",
    "worker_effort",
    "duration_ms",
    "tool_elapsed_ms",
    "files_changed",
    "new_files",
    "lines_added",
    "lines_removed",
    "strikes_write",
    "step0_stops",
    "allowlist_violations",
    "oracle_tampered",
    "forbidden_hits",
    "harvested_net_tokens",
    "harvested_overhead_tokens",
    "effective_cost_usd",
    "quality",
    "regression",
  ];
  const esc = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [cols.join(",")];
  for (const t of r.filteredTasks) rows.push(cols.map((c) => esc(t[c])).join(","));
  return rows.join("\n") + "\n";
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function svgBarChart(items, maxVal, color = "#38bdf8") {
  if (!items.length) return `<p class="muted">No data yet.</p>`;
  const rowH = 28;
  const h = items.length * rowH + 10;
  const cap = Math.max(maxVal || 1, ...items.map((i) => i.value || 0), 1);
  const bars = items
    .map((it, idx) => {
      const y = idx * rowH + 6;
      const w = Math.max(2, Math.round(((it.value || 0) / cap) * 240));
      return `<g transform="translate(0,${y})">
        <text x="0" y="14" fill="#cbd5e1" font-size="12">${escHtml(it.label.slice(0, 28))}</text>
        <rect x="200" y="3" width="${w}" height="15" rx="3" fill="${color}"/>
        <text x="${206 + w}" y="14" fill="#f8fafc" font-size="12">${escHtml(it.display)}</text>
      </g>`;
    })
    .join("");
  return `<svg width="100%" viewBox="0 0 540 ${h}" xmlns="http://www.w3.org/2000/svg">${bars}</svg>`;
}

function renderHtml(r) {
  const o = r.overall;
  const u = r.usage;
  const harnessItems = Object.entries(r.usageByHarness).map(([k, s]) => ({
    label: k,
    value: s.net.total,
    display: `${fmtTok(s.net.total)} (${fmtPct(s.cacheReadPct)} cache)`,
  }));
  const modelItems = Object.entries(r.usageByModel)
    .slice(0, 10)
    .map(([k, s]) => ({
      label: k,
      value: s.net.total,
      display: `${fmtTok(s.net.total)} · ${s.net.turns}t`,
    }));
  const workerItems = Object.entries(r.byWorker).map(([k, s]) => ({
    label: k,
    value: s.buildFirstPassPct ?? 0,
    display: `${fmtPct(s.buildFirstPassPct)} (n=${s.buildsCount})`,
  }));

  const usageRows = Object.entries(r.usageByModel)
    .map(
      ([k, s]) => `<tr>
      <td><code>${escHtml(k)}</code></td>
      <td>${s.net.turns}</td><td>${fmtTok(s.net.total)}</td>
      <td>${fmtTok(s.net.input)}</td><td>${fmtTok(s.net.cacheRead)} (${fmtPct(s.cacheReadPct)})</td>
      <td>${fmtTok(s.net.cacheWrite)}</td><td>${fmtTok(s.net.output)}</td>
      <td>${fmtTok(s.net.thinking)}</td><td>${s.benchOverheadTokenPct}%</td>
      <td>${fmtUsd(s.net.pricedTurns ? s.net.costUsd : null)}</td>
    </tr>`,
    )
    .join("");

  const diagHtml = r.diagnostics
    .map((d) => `<li class="sev-${escHtml(d.severity)}"><strong>[${escHtml(d.severity.toUpperCase())}]</strong> ${escHtml(d.message)}</li>`)
    .join("");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>/surg Telemetry & Usage Dashboard</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background:#0f172a; color:#e2e8f0; margin:0; padding:24px; line-height:1.45; }
  h1,h2 { margin:0 0 12px; color:#f8fafc; }
  .muted { color:#94a3b8; font-size:13px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(165px,1fr)); gap:12px; margin:16px 0; }
  .kpi { background:#1e293b; border:1px solid #334155; border-radius:10px; padding:14px; }
  .kpi .v { font-size:22px; font-weight:700; color:#38bdf8; }
  .kpi .l { font-size:11px; color:#94a3b8; text-transform:uppercase; letter-spacing:.04em; }
  .charts { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:16px; margin:16px 0; }
  .card { background:#1e293b; border:1px solid #334155; border-radius:10px; padding:16px; margin-bottom:16px; overflow-x:auto; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:8px 10px; border-bottom:1px solid #334155; }
  th { color:#94a3b8; font-weight:600; }
  code { background:#0f172a; padding:2px 5px; border-radius:4px; font-size:12px; }
  ul.diag { list-style:none; padding:0; margin:0; }
  ul.diag li { padding:8px 10px; border-radius:6px; margin-bottom:6px; background:#0f172a; }
  .sev-warn { border-left:3px solid #f59e0b; }
  .sev-alert { border-left:3px solid #ef4444; }
  .sev-ok { border-left:3px solid #22c55e; }
  .sev-info { border-left:3px solid #38bdf8; }
</style></head><body>
  <h1>/surg Longitudinal Usage & Benchmark Dashboard</h1>
  <p class="muted">Generated ${escHtml(r.generatedAt)} · Store: <code>${escHtml(r.dataDir)}</code> · Shards: ${r.shardCount}</p>
  <div class="grid">
    <div class="kpi"><div class="l">Net Tokens</div><div class="v">${fmtTok(u.net.total)}</div></div>
    <div class="kpi"><div class="l">Cache Read %</div><div class="v">${fmtPct(u.cacheReadPct)}</div></div>
    <div class="kpi"><div class="l">Bench Overhead %</div><div class="v">${u.benchOverheadTokenPct}%</div></div>
    <div class="kpi"><div class="l">Net Est. Cost (${u.net.pricedTurns}/${u.net.turns} calls priced)</div><div class="v">${fmtUsd(u.net.pricedTurns ? u.net.costUsd : null)}</div></div>
    <div class="kpi"><div class="l">/surg Tasks</div><div class="v">${o.total}</div></div>
    <div class="kpi"><div class="l">Build 1st-Pass</div><div class="v">${fmtPct(o.buildFirstPassPct)}</div></div>
    <div class="kpi"><div class="l">Gate-Flagged Runs</div><div class="v">${o.gateFlaggedRuns}</div></div>
    <div class="kpi"><div class="l">Median CLI Runtime</div><div class="v">${fmtMs(o.medianToolOverheadMs)}</div></div>
  </div>
  <section class="card"><h2>Tuning Diagnostics</h2><ul class="diag">${diagHtml}</ul></section>
  <div class="charts">
    <section class="card"><h2>Net Tokens by Harness</h2>${svgBarChart(harnessItems, null, "#38bdf8")}</section>
    <section class="card"><h2>Top Models (Net Tokens)</h2>${svgBarChart(modelItems, null, "#a78bfa")}</section>
    <section class="card"><h2>Worker 1st-Pass Acceptance</h2>${svgBarChart(workerItems, 100, "#22c55e")}</section>
  </div>
  <section class="card"><h2>Detailed Usage by Model (Net vs Overhead)</h2>
    <table><thead><tr><th>Harness / Model</th><th>Net Turns</th><th>Net Total</th><th>Uncached In</th><th>Cache Read</th><th>Cache Write</th><th>Output</th><th>Thinking</th><th>Overhead</th><th>Est. Cost</th></tr></thead>
    <tbody>${usageRows || '<tr><td colspan="10" class="muted">Run harvest to populate usage.</td></tr>'}</tbody></table>
  </section>
</body></html>`;
}

function cmdRecon(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const repo = getRepoContext(cwd);
  const project = flags.project || repo.project;
  const store = ensureStoreDirs();

  let branch = "(non-git)";
  let head = "(none)";
  let dirtyCount = 0;
  let recentCommits = [];
  if (repo.isGit) {
    branch = git(["rev-parse", "--abbrev-ref", "HEAD"], repo.repoRoot).stdout.trim() || "(detached)";
    head = git(["rev-parse", "--short", "HEAD"], repo.repoRoot).stdout.trim() || "(unborn)";
    const st = git(["status", "--porcelain=v1"], repo.repoRoot);
    if (st.status === 0) dirtyCount = st.stdout.split(/\r?\n/).filter(Boolean).length;
    const lg = git(["log", "--oneline", "-n", "5"], repo.repoRoot);
    if (lg.status === 0) recentCommits = lg.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  const stackMarkers = [
    ["package.json", "node/js"],
    ["tsconfig.json", "typescript"],
    ["CMakeLists.txt", "cmake/c++"],
    ["pyproject.toml", "python"],
    ["Cargo.toml", "rust"],
    ["go.mod", "go"],
    ["Makefile", "make"],
    ["AGENTS.md", "AGENTS.md"],
    ["CLAUDE.md", "CLAUDE.md"],
  ];
  const detectedStacks = stackMarkers.filter(([f]) => existsSync(path.join(repo.repoRoot, f))).map(([, tag]) => tag);

  const ignoreTop = new Set([".git", "node_modules", "dist", "build", "out", ".venv", "__pycache__", ".next", "target"]);
  let topEntries = [];
  try {
    topEntries = readdirSync(repo.repoRoot, { withFileTypes: true })
      .filter((e) => !ignoreTop.has(e.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
      .slice(0, 20);
  } catch {}

  let activeLessons = [];
  if (existsSync(store.dbPath) || listShardFiles(store).length > 0) {
    const { db } = syncDatabase(store);
    activeLessons = db
      .prepare("SELECT lesson_id, project, rule, check_cmd, evidence_runs_json FROM lessons WHERE LOWER(project) IN (LOWER(?), 'global') AND status = 'active' ORDER BY updated_at DESC LIMIT ?")
      .all(project, MAX_ACTIVE_LESSONS_PER_PROJECT)
      .map((l) => ({
        id: l.lesson_id,
        project: l.project,
        rule: l.rule,
        check: l.check_cmd,
        n: JSON.parse(l.evidence_runs_json || "[]").length,
      }));
    db.close();
  }

  const payload = {
    ok: true,
    project,
    repoRoot: repo.repoRoot,
    isGit: repo.isGit,
    branch,
    head,
    dirtyCount,
    detectedStacks,
    topEntries,
    recentCommits,
    activeLessons,
  };
  if ((flags.format || "text").toLowerCase() === "json") return payload;

  const lines = [
    `RECON ${project} | ${branch}@${head} | dirty=${dirtyCount} | stack=${detectedStacks.join(",") || "unknown"}`,
    `TOP: ${topEntries.join("  ")}`,
  ];
  if (recentCommits.length) {
    lines.push(`RECENT:`);
    for (const c of recentCommits.slice(0, 5)) lines.push(`  ${c.slice(0, 100)}`);
  }
  if (activeLessons.length) {
    lines.push(`GOTCHAS (${activeLessons.length}):`);
    for (const l of activeLessons.slice(0, 10)) {
      lines.push(`  - ${l.rule.slice(0, 140)}${l.check ? ` [${l.check}]` : ""} (n=${l.n})`);
    }
  }
  process.stdout.write(lines.slice(0, 35).join("\n") + "\n");
  return null;
}

function cmdAdvise(flags) {
  const r = aggregateReport(flags);
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const proj = flags.project || null;
  const activeLessons = proj
    ? db
        .prepare("SELECT lesson_id, rule, check_cmd, evidence_runs_json, updated_at FROM lessons WHERE LOWER(project) IN (LOWER(?), 'global') AND status = 'active' ORDER BY updated_at DESC LIMIT 10")
        .all(proj)
    : db.prepare("SELECT lesson_id, project, rule, check_cmd, evidence_runs_json, updated_at FROM lessons WHERE status = 'active' ORDER BY updated_at DESC LIMIT 10").all();
  db.close();

  const recommendations = [];
  const workerArms = [];
  for (const [workerKey, s] of Object.entries(r.byWorker)) {
    const ci = s.writeQualityCI;
    const safetyClean = s.gateFlaggedRuns === 0;
    const verdict = !ci.sufficient
      ? "insufficient_n"
      : !safetyClean
        ? "safety_hold"
        : ci.loPct >= 80
          ? "proven_safe"
          : ci.hiPct < 75
            ? "underperforming"
            : "borderline";
    workerArms.push({
      worker: workerKey,
      writeBuilds: s.writeBuildsCount,
      writeQualityCI: ci,
      safetyClean,
      medianWorkerTokens: s.medianWorkerTokensPerAccepted,
      medianDriverTokens: s.medianDriverTokensPerAccepted,
      providerErrors: s.providerErrors,
      verdict,
    });
  }

  // 1. Wilson-gated worker routing advice (never overfits n < 10)
  const provenArms = workerArms.filter((a) => a.verdict === "proven_safe");
  if (provenArms.length > 0) {
    provenArms.sort((a, b) => (a.medianWorkerTokens ?? Infinity) - (b.medianWorkerTokens ?? Infinity));
    const best = provenArms[0];
    recommendations.push({
      category: "routing",
      confidence: "high",
      action: `Prefer ${best.worker} (Wilson 95% LCB=${best.writeQualityCI.loPct}% >= 80%, n=${best.writeBuilds}, med worker=${fmtTok(best.medianWorkerTokens)}).`,
    });
  } else {
    recommendations.push({
      category: "routing",
      confidence: "abstain",
      action: `Keep Build default at 'high' effort (insufficient n < 10 write builds per arm; n=${r.overall.writeBuildsCount} total). Downshift to 'medium' only for repetitive slices after 1 representative slice passes consumer checks.`,
    });
  }

  for (const arm of workerArms.filter((a) => a.verdict === "underperforming")) {
    recommendations.push({
      category: "routing",
      confidence: "high",
      action: `Demote/escalate ${arm.worker}: Wilson 95% UCB=${arm.writeQualityCI.hiPct}% < 75% (n=${arm.writeBuilds}). Raise effort or switch model family.`,
    });
  }

  // 2. Context hygiene, startup bloat, cache-thrash & provider cliff advice (turn-level n is large right away!)
  for (const [harness, u] of Object.entries(r.usageByHarness)) {
    if (u.startupSessions >= 3 && u.startupMedK != null && u.startupMedK >= 30) {
      recommendations.push({
        category: "startup_bloat",
        confidence: u.startupMedK >= 50 ? "high" : "medium",
        action: `${harness} sessions: ${u.startupMedK}k median on Turn 1 (max ${u.startupMaxK}k, ${u.startupSessions} sessions). ${describeStartup(harness, flags)}`,
      });
    }
    if (u.net.turns >= 20 && u.avgCtxK != null && u.avgCtxK > 85) {
      recommendations.push({
        category: "context_hygiene",
        confidence: "high",
        action: `${harness} pool averages ${u.avgCtxK}k ctx per model call (peak ${u.peakCtxK}k across ${u.net.turns} calls). Trigger 'surg-bench.mjs capsule' at verified batch boundaries (>25 Driver turns or >85k ctx) to stay below Context Rot & cliffs.`,
      });
    }
    if (u.net.turns >= 10 && u.cacheReadPct != null && u.cacheReadPct < 70) {
      recommendations.push({
        category: "cache_hygiene",
        confidence: "high",
        action: `${harness} cache-read share is ${u.cacheReadPct}% (<70% target across ${u.net.turns} turns). Freeze Token-0 prefixes, avoid mid-thread effort/model flips, and watch Anthropic 5m request-start TTL during long builds.`,
      });
    }
    if (harness === "codex" && u.peakCtxK != null && u.peakCtxK >= 250) {
      recommendations.push({
        category: "pricing_cliff",
        confidence: "high",
        action: `Codex peaked at ${u.peakCtxK}k ctx (over 272k, OpenAI API list price is 2x input / 1.5x output; a ChatGPT plan has no per-token bill and surg has not measured a quota effect). Rotate Codex workers via State Capsule at <=75k.`,
      });
    }
    if (u.rateLimitPrimaryPct != null && u.rateLimitPrimaryPct >= 70) {
      recommendations.push({
        category: "quota_balance",
        confidence: "high",
        action: `${harness} 5h quota is at ${u.rateLimitPrimaryPct}% (7d=${u.rateLimitSecondaryPct ?? "—"}%, read ${u.rateLimitAsOf}). Route next worker batch to an alternate provider pool.`,
      });
    }
  }

  // 2b. Antigravity Carbon 3x quota-weight guardrail
  const agyTotalFeu = r.usageByHarness.antigravity?.net?.quotaFeuProxy || 0;
  const agyCarbonFeu = Object.entries(r.usageByModel || {})
    .filter(([k]) => /^antigravity\/.*carbon/i.test(k))
    .reduce((sum, [, s]) => sum + (s.net?.quotaFeuProxy || 0), 0);
  if (agyTotalFeu > 0 && agyCarbonFeu / agyTotalFeu > 0.1) {
    const sharePct = Math.round((agyCarbonFeu / agyTotalFeu) * 1000) / 10;
    recommendations.push({
      category: "quota_balance",
      confidence: "high",
      action: `Gemini 4 Carbon accounts for ${sharePct}% of Antigravity quota-weighted FEU (weight 3.0 = ~4x Neon, ~8x Hydrogen). Shift Antigravity traffic to Neon/Hydrogen and route frontier work to Opus 5.5 or GPT-6.2 Astra.`,
    });
  }

  // 2c. 45-day stale playbook rot check (ACE rot-sweep)
  const staleCutoffMs = Date.now() - LESSON_STALE_DAYS * 86_400_000;
  const staleLessons = activeLessons.filter((l) => l.updated_at && Date.parse(l.updated_at) < staleCutoffMs);
  if (staleLessons.length > 0) {
    recommendations.push({
      category: "playbook_hygiene",
      confidence: "high",
      action: `${staleLessons.length} active lesson(s) untouched >${LESSON_STALE_DAYS}d (${staleLessons.map((l) => l.lesson_id).join(", ")}). Re-verify or retire with 'lesson retire' to prevent playbook rot.`,
    });
  }

  // 3. Provider drop resilience advice
  if (r.overall.providerErrors >= 2) {
    recommendations.push({
      category: "reliability",
      confidence: "high",
      action: `${r.overall.providerErrors} provider error(s) recorded (surg stores no cause). Enforce the 25-turn worker soft cap, chunk by testable behavior, and use cross-family 2nd-strike retry before inline escalation.`,
    });
  }

  const payload = {
    ok: true,
    generatedAt: r.generatedAt,
    project: proj || "(all)",
    routingConfidence: provenArms.length ? "statistical_wilson_95" : "insufficient_n",
    workerArms,
    activeLessonsCount: activeLessons.length,
    activeLessons: activeLessons.map((l) => ({ id: l.lesson_id, project: l.project || proj, rule: l.rule, check: l.check_cmd })),
    recommendations,
  };

  if ((flags.format || "text").toLowerCase() === "json") return payload;
  const out = [
    `=== /surg Adaptive Routing & Efficiency Advisor (${r.generatedAt}) ===`,
    `Scope: ${payload.project} | Routing Confidence: ${payload.routingConfidence} | Active Gotchas: ${payload.activeLessonsCount}`,
    ``,
    `-- Recommendations --`,
  ];
  for (const rec of recommendations) {
    out.push(`  [${rec.category.toUpperCase()} / ${rec.confidence}] ${rec.action}`);
  }
  if (activeLessons.length) {
    out.push(``, `-- Active Gotchas to Inject Before Brief --`);
    for (const l of activeLessons) out.push(`  - ${l.rule}${l.check_cmd ? ` [check: ${l.check_cmd}]` : ""}`);
  }
  process.stdout.write(out.join("\n") + "\n");
  return null;
}

function cmdEvolve(flags) {
  const r = aggregateReport(flags);
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const replaySet = flags.set || "core";
  const replayRows = db.prepare("SELECT * FROM replay_runs WHERE replay_set = ? ORDER BY timestamp ASC").all(replaySet);
  const lessons = db.prepare("SELECT * FROM lessons WHERE status = 'active' ORDER BY updated_at DESC").all();
  db.close();

  const versions = Object.entries(r.bySkillVersion).map(([ver, s]) => ({
    version: ver,
    tasks: s.total,
    writeBuilds: s.writeBuildsCount,
    writeQualityCI: s.writeQualityCI,
    reworkCI: s.reworkCI,
    medianDriverTokens: s.medianDriverTokensPerAccepted,
    medianWorkerTokens: s.medianWorkerTokensPerAccepted,
    safetyViolations: s.gateFlaggedRuns,
  }));

  const proposals = [];
  if (r.usage.avgCtxK != null && r.usage.avgCtxK > 85) {
    proposals.push({
      id: "prop-capsule-cadence",
      priority: "P0",
      evidence: `Mean context across ${r.usage.net.turns} net turns is ${r.usage.avgCtxK}k (peak ${r.usage.peakCtxK}k).`,
      action: "Enforce State Capsule handoffs at verified batch boundaries (>25 Driver turns or >85k ctx) and keep oracle outputs clipped via 'surg-bench.mjs oracle'.",
      safeToAutoApply: false,
    });
  }
  if (r.usageByHarness.codex?.peakCtxK != null && r.usageByHarness.codex.peakCtxK >= 250) {
    proposals.push({
      id: "prop-cliff-272k",
      priority: "P0",
      evidence: `Codex peaked at ${r.usageByHarness.codex.peakCtxK}k ctx (above 272k the API list price doubles for input and is 1.5x for output; not a bill on a ChatGPT plan).`,
      action: "Cap Codex worker segments at <=75k via State Capsules and 25-turn soft cap.",
      safeToAutoApply: false,
    });
  }
  const agyTotalFeuEv = r.usageByHarness.antigravity?.net?.quotaFeuProxy || 0;
  const agyCarbonFeuEv = Object.entries(r.usageByModel || {})
    .filter(([k]) => /^antigravity\/.*carbon/i.test(k))
    .reduce((sum, [, s]) => sum + (s.net?.quotaFeuProxy || 0), 0);
  if (agyTotalFeuEv > 0 && agyCarbonFeuEv / agyTotalFeuEv > 0.1) {
    proposals.push({
      id: "prop-carbon-quota",
      priority: "P1",
      evidence: `Gemini 4 Carbon consumed ${Math.round((agyCarbonFeuEv / agyTotalFeuEv) * 1000) / 10}% of Antigravity quota-weighted FEU (weight 3.0 = ~4x Neon, ~8x Hydrogen).`,
      action: "Prefer Gemini 4 Neon/Hydrogen (1x) on Antigravity and keep frontier work on Claude Opus 5.5 or GPT-6.2 Astra.",
      safeToAutoApply: false,
    });
  }
  const staleCutoffEvMs = Date.now() - LESSON_STALE_DAYS * 86_400_000;
  const staleLessonsEv = lessons.filter((l) => l.updated_at && Date.parse(l.updated_at) < staleCutoffEvMs);
  if (staleLessonsEv.length > 0) {
    proposals.push({
      id: "prop-stale-lessons",
      priority: "P1",
      evidence: `${staleLessonsEv.length} active lesson(s) older than ${LESSON_STALE_DAYS} days (${staleLessonsEv.map((l) => l.lesson_id).join(", ")}).`,
      action: "Re-verify or retire stale lessons ('surg-bench.mjs lesson retire --id <id>') to prevent playbook rot.",
      safeToAutoApply: false,
    });
  }
  if (r.overall.providerErrors >= 2) {
    proposals.push({
      id: "prop-turn-cap",
      priority: "P1",
      evidence: `${r.overall.providerErrors} upstream provider drop(s) observed (${r.overall.rescuedProviderErrors} rescued).`,
      action: "Verify workers respect the 25-turn soft cap in references/worker.md and split multi-module work by testable behavior.",
      safeToAutoApply: false,
    });
  }
  if (replayRows.length === 0) {
    proposals.push({
      id: "prop-seed-replay",
      priority: "P1",
      evidence: `0 paired replay runs recorded for set "${replaySet}".`,
      action: `Freeze 3-5 representative tasks with 'surg-bench.mjs replay add --set ${replaySet}' so future skill versions compare on identical base commits + oracles.`,
      safeToAutoApply: false,
    });
  }
  if (r.overall.reworkCheckedCount > 0 && r.overall.reworkHits > 0) {
    proposals.push({
      id: "prop-rework-audit",
      priority: "P1",
      evidence: `14-day rework detected on ${r.overall.reworkHits}/${r.overall.reworkCheckedCount} accepted runs.`,
      action: "Inspect reworked files via 'surg-bench.mjs rework' and codify recurring gaps via 'lesson add' or Judge triggers.",
      safeToAutoApply: false,
    });
  }

  const payload = {
    ok: true,
    generatedAt: r.generatedAt,
    versions,
    replaySet,
    replayRunsCount: replayRows.length,
    activeLessonsCount: lessons.length,
    proposals,
  };

  if ((flags.format || "md").toLowerCase() === "json") return payload;
  const lines = [
    `# /surg Weekly Evolution Digest (${r.generatedAt})`,
    ``,
    `## Skill Version Cohorts (Historical — Confirm Changes on Paired Replay Sets)`,
    `| Version | Tasks | Write Builds | Write Quality (Wilson 95% CI) | Med Driver Tok | Med Worker Tok | Safety Catches |`,
    `|---|---:|---:|---|---:|---:|---:|`,
  ];
  for (const v of versions) {
    const ci = v.writeQualityCI;
    const ciStr = ci.n ? `${fmtPct(ci.ratePct)} [${fmtPct(ci.loPct)}-${fmtPct(ci.hiPct)}]${ci.sufficient ? "" : " (n<10)"}` : "—";
    lines.push(
      `| \`${v.version}\` | ${v.tasks} | ${v.writeBuilds} | ${ciStr} | ${fmtTok(v.medianDriverTokens)} | ${fmtTok(v.medianWorkerTokens)} | ${v.safetyViolations} |`,
    );
  }
  lines.push(``, `## Evidence-Backed Proposals (Human-Approved Promotion Only)`);
  if (!proposals.length) lines.push(`- No pending changes; all telemetry guardrails are green.`);
  for (const p of proposals) {
    lines.push(`- **[${p.priority}] \`${p.id}\`:** ${p.action} *(Evidence: ${p.evidence})*`);
  }
  lines.push(``);
  process.stdout.write(lines.join("\n"));
  return null;
}

function cmdStats(flags) {
  const r = aggregateReport(flags);
  const by = (flags.by || "worker").toLowerCase();
  const groups =
    by === "kind"
      ? r.byTaskKind
      : by === "project"
        ? r.byProject
        : by === "version"
          ? r.bySkillVersion
          : r.byWorker;

  const pools = {};
  for (const [h, s] of Object.entries(r.usageByHarness)) {
    pools[h] = {
      sessions: s.sessionsCount,
      netTurns: s.net.turns,
      netTokens: s.net.total,
      startupMedK: s.startupMedK,
      startupMaxK: s.startupMaxK,
      avgCtxK: s.avgCtxK,
      peakCtxK: s.peakCtxK,
      cacheReadPct: s.cacheReadPct,
      gateOverheadPct: s.gateOverheadTokenPct,
      telemetryOverheadPct: s.telemetryOverheadTokenPct,
      rateLimitPrimaryPct: s.rateLimitPrimaryPct,
      rateLimitSecondaryPct: s.rateLimitSecondaryPct,
      feuProxy: s.net.quotaFeuProxy,
    };
  }

  const payload = {
    ok: true,
    generatedAt: r.generatedAt,
    groupedBy: by,
    overall: {
      tasks: r.overall.total,
      writeBuilds: r.overall.writeBuildsCount,
      writeQualityCI: r.overall.writeQualityCI,
      dispatchGreenCI: r.overall.dispatchGreenCI,
      step0SpecCatches: r.overall.step0StopsCount,
      providerErrors: r.overall.providerErrors,
      rescuedProviderErrors: r.overall.rescuedProviderErrors,
      reworkCI: r.overall.reworkCI,
      medianDriverTokensPerAccepted: r.overall.medianDriverTokensPerAccepted,
      medianWorkerTokensPerAccepted: r.overall.medianWorkerTokensPerAccepted,
      safetyViolations: r.overall.gateFlaggedRuns,
    },
    pools,
    groups: Object.fromEntries(
      Object.entries(groups).map(([k, s]) => [
        k,
        {
          total: s.total,
          writeBuilds: s.writeBuildsCount,
          writeQualityCI: s.writeQualityCI,
          dispatchGreenCI: s.dispatchGreenCI,
          step0SpecCatches: s.step0StopsCount,
          rescuedProviderErrors: s.rescuedProviderErrors,
          reworkCI: s.reworkCI,
          medianDriverTokensPerAccepted: s.medianDriverTokensPerAccepted,
          medianWorkerTokensPerAccepted: s.medianWorkerTokensPerAccepted,
          medianDurationMs: s.medianDurationMs,
        },
      ]),
    ),
    diagnostics: r.diagnostics,
  };

  if ((flags.format || "text").toLowerCase() === "json") return payload;

  const o = payload.overall;
  const fmtCI = (ci) =>
    !ci || !ci.n
      ? "—"
      : `${fmtPct(ci.ratePct)} [95%CI ${fmtPct(ci.loPct)}-${fmtPct(ci.hiPct)}]${ci.sufficient ? "" : " (insufficient n)"}`;
  const out = [
    `=== /surg Statistical Health & Per-Pool Stats (${r.generatedAt}) ===`,
    `Write-Build Quality: ${fmtCI(o.writeQualityCI)} (n=${o.writeBuilds}, rescued=${o.rescuedProviderErrors})`,
    `Dispatch-to-Green:   ${fmtCI(o.dispatchGreenCI)} (Step-0 spec catches=${o.step0SpecCatches}, provider drops=${o.providerErrors})`,
    `14-Day Rework Rate:  ${fmtCI(o.reworkCI)} | Gate-Flagged Runs: ${o.safetyViolations}`,
    `Median Tokens / Accepted Task: driver=${fmtTok(o.medianDriverTokensPerAccepted)} | worker=${fmtTok(o.medianWorkerTokensPerAccepted)}`,
    ``,
    `-- Per-Pool Usage (Primary Quota View) --`,
  ];
  for (const [h, p] of Object.entries(pools)) {
    const rl =
      p.rateLimitPrimaryPct != null || p.rateLimitSecondaryPct != null
        ? ` rl=${p.rateLimitPrimaryPct ?? "—"}%/${p.rateLimitSecondaryPct ?? "—"}%`
        : "";
    const t1 = p.startupMedK != null ? ` t1_med=${String(p.startupMedK + "k").padEnd(6)}` : "";
    out.push(
      `  ${h.padEnd(14)} turns=${String(p.netTurns).padEnd(5)} net=${fmtTok(p.netTokens).padEnd(8)} avg_ctx=${String((p.avgCtxK ?? "—") + "k").padEnd(7)} peak=${String((p.peakCtxK ?? "—") + "k").padEnd(7)} cache=${fmtPct(p.cacheReadPct).padEnd(6)} feu_proxy=${fmtTok(p.feuProxy)}${t1}${rl}`,
    );
  }
  out.push(``, `-- Breakdown by ${by} (Wilson 95% CI) --`);
  for (const [k, g] of Object.entries(payload.groups)) {
    out.push(
      `  ${k.padEnd(32)} write_qual=${fmtCI(g.writeQualityCI)} | med_drv=${fmtTok(g.medianDriverTokensPerAccepted)} | med_wrk=${fmtTok(g.medianWorkerTokensPerAccepted)}`,
    );
  }
  out.push(``, `-- Diagnostics --`);
  for (const d of r.diagnostics) out.push(`  [${d.severity.toUpperCase()}] ${d.message}`);
  process.stdout.write(out.join("\n") + "\n");
  return null;
}

function cmdReport(flags) {
  const report = aggregateReport(flags);
  const fmt = (flags.format || "text").toLowerCase();
  let output;
  if (fmt === "json") {
    const { filteredTasks: _omit, ...slim } = report;
    output = JSON.stringify(slim, null, 2) + "\n";
  } else if (fmt === "md" || fmt === "markdown") output = renderMarkdown(report);
  else if (fmt === "csv") output = renderCsv(report);
  else if (fmt === "html") output = renderHtml(report);
  else output = renderText(report);

  if (flags.out) {
    const outPath = path.resolve(flags.out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, output, "utf8");
    return { ok: true, format: fmt, outPath, tasks: report.overall.total, turns: report.usage.grossTurns };
  }
  process.stdout.write(output);
  return null;
}

function cmdList(flags) {
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const limit = parseOptionalInt(flags.limit) ?? 20;
  const rows = db.prepare("SELECT * FROM v_tasks ORDER BY timestamp DESC LIMIT ?").all(limit);
  db.close();
  if ((flags.format || "text") === "json") return { ok: true, count: rows.length, tasks: rows };
  for (const t of rows) {
    process.stdout.write(
      `${(t.timestamp || "").slice(0, 19).replace("T", " ")}  ${t.event_id}  [${t.project || "?"}]  ${t.mode}/${t.task_kind}  ${t.outcome}  ${fmtMs(t.duration_ms)}  +${t.lines_added ?? 0}/-${t.lines_removed ?? 0}\n`,
    );
  }
  return null;
}

function cmdArchive(flags) {
  const before = typeof flags.before === "string" ? flags.before.trim() : "";
  if (!/^\d{4}-\d{2}$/.test(before)) {
    return { ok: false, error: "--before YYYY-MM is required (e.g. --before 2026-01)" };
  }
  const store = ensureStoreDirs();
  const outDir = path.resolve(flags.out || flags["drive-dir"] || path.join(store.dir, "cold-archive"));
  const prune = Boolean(flags.prune);

  const shardMonthRe = /-(\d{4}-\d{2})\.jsonl$/;
  const allShards = listShardFiles(store);
  const byYear = new Map();
  for (const fp of allShards) {
    const base = path.basename(fp);
    const m = shardMonthRe.exec(base);
    if (!m) continue;
    const ym = m[1];
    if (ym >= before) continue;
    const year = ym.slice(0, 4);
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push({ path: fp, name: base, ym });
  }

  if (byYear.size === 0) {
    return { ok: true, before, outDir, archivedYears: [], prunedShards: [], message: `No shards older than ${before}.` };
  }

  mkdirSync(outDir, { recursive: true });
  mkdirSync(store.archivesDir, { recursive: true });

  const archivedYears = [];
  const prunedShards = [];
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  for (const [year, shards] of [...byYear.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    shards.sort((a, b) => a.name.localeCompare(b.name));
    const chunks = [];
    let taskCount = 0;
    let writeBuildCount = 0;
    let acceptedCount = 0;
    const usageByHarness = {};

    for (const s of shards) {
      const text = readFileSync(s.path, "utf8");
      if (text) chunks.push(text.endsWith("\n") ? text : text + "\n");
      for (const rawLine of text.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        let ev;
        try {
          ev = JSON.parse(rawLine);
        } catch {
          continue;
        }
        if (ev.kind === "task") {
          taskCount++;
          if (ev.mode === "build" && ev.outcome !== "step0_stop") writeBuildCount++;
          if (ev.outcome === "accepted") acceptedCount++;
        } else if (ev.kind === "llm_turn" && !ev.is_bench_overhead) {
          const h = ev.harness || "unknown";
          if (!usageByHarness[h]) {
            usageByHarness[h] = { turns: 0, netTokens: 0, inputPool: 0, cacheRead: 0, ctxSum: 0, peakCtx: 0, feuProxy: 0 };
          }
          const u = usageByHarness[h];
          const inTok = ev.input_tokens || 0;
          const cr = ev.cache_read_tokens || 0;
          const cw = ev.cache_write_tokens || 0;
          const outTok = ev.output_tokens || 0;
          const ctx = inTok + cr + cw;
          u.turns++;
          u.netTokens += ev.total_tokens || ctx + outTok;
          u.inputPool += ctx;
          u.cacheRead += cr;
          u.ctxSum += ctx;
          if (ctx > u.peakCtx) u.peakCtx = ctx;
          u.feuProxy += ev.quota_feu || 0;
        }
      }
    }

    const rawBuf = Buffer.from(chunks.join(""), "utf8");
    const gzBuf = gzipSync(rawBuf, { level: 9 });
    const gzName = `surg-telemetry-${year}.jsonl.gz`;
    const gzPath = path.join(outDir, gzName);
    const sha256 = createHash("sha256").update(gzBuf).digest("hex");
    writeFileSync(gzPath, gzBuf);
    writeFileSync(path.join(outDir, `surg-telemetry-${year}.sha256`), `${sha256}  ${gzName}\n`, "utf8");

    // Verify archive on disk before ever pruning raw monthly shards
    const verifiedSha = createHash("sha256").update(readFileSync(gzPath)).digest("hex");
    if (verifiedSha !== sha256) {
      return { ok: false, error: `Checksum mismatch verifying ${gzPath}; aborting archive.` };
    }

    const harnessRollup = {};
    for (const [h, u] of Object.entries(usageByHarness)) {
      harnessRollup[h] = {
        turns: u.turns,
        netTokens: u.netTokens,
        avgCtxK: u.turns ? Math.round((u.ctxSum / u.turns / 1000) * 10) / 10 : 0,
        peakCtxK: Math.round((u.peakCtx / 1000) * 10) / 10,
        cacheReadPct: u.inputPool ? Math.round((u.cacheRead / u.inputPool) * 1000) / 10 : null,
        feuProxy: Math.round(u.feuProxy * 100) / 100,
      };
    }

    const summaryPath = path.join(store.archivesDir, `summary-${year}.json`);
    const summaryObj = {
      schema_version: SCHEMA_VERSION,
      year,
      archivedAt: new Date().toISOString(),
      archiveFile: gzName,
      sha256,
      rawBytes: rawBuf.length,
      gzipBytes: gzBuf.length,
      sourceShards: shards.map((s) => s.name),
      taskCount,
      writeBuildCount,
      acceptedCount,
      usageByHarness: harnessRollup,
    };
    writeFileSync(summaryPath, JSON.stringify(summaryObj, null, 2) + "\n", "utf8");

    if (prune) {
      for (const s of shards) {
        rmSync(s.path, { force: true });
        prunedShards.push(s.name);
      }
    }

    totalRawBytes += rawBuf.length;
    totalGzipBytes += gzBuf.length;
    archivedYears.push({
      year,
      archivePath: gzPath,
      summaryPath,
      sha256,
      rawBytes: rawBuf.length,
      gzipBytes: gzBuf.length,
      shards: shards.map((s) => s.name),
    });
  }

  const savingsPct = totalRawBytes > 0 ? Math.round((1 - totalGzipBytes / totalRawBytes) * 1000) / 10 : 0;
  return {
    ok: true,
    before,
    outDir,
    prune,
    archivedYears,
    prunedShards,
    rawBytes: totalRawBytes,
    gzipBytes: totalGzipBytes,
    savingsPct,
  };
}

function cmdMaintain(flags) {
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const repo = getRepoContext(cwd);
  const store = ensureStoreDirs();

  // 1. Harvest local transcripts across all 3 harnesses
  const harvest = flags["no-harvest"] ? { skipped: true } : cmdHarvest(flags);

  // 2. Check 14-day rework if inside a git repo
  const rework =
    flags["no-rework"] || !repo.isGit
      ? { skipped: true, reason: flags["no-rework"] ? "disabled" : "non-git" }
      : cmdRework({ ...flags, cwd: repo.repoRoot, record: true });

  // 3. Optional cold archive (before syncing GitHub)
  const archive = flags["archive-before"]
    ? cmdArchive({
        before: flags["archive-before"],
        out: flags.out || flags["drive-dir"],
        prune: Boolean(flags.prune),
      })
    : null;

  // 4. Refresh local HTML dashboard + pull stats & advisor recommendations
  const report = aggregateReport(flags);
  mkdirSync(store.reportsDir, { recursive: true });
  const dashboardPath = path.join(store.reportsDir, "dashboard.html");
  writeFileSync(dashboardPath, renderHtml(report), "utf8");

  const advise = cmdAdvise({ ...flags, format: "json" });
  const evolve = cmdEvolve({ ...flags, format: "json" });

  // 5. Optional GitHub sync (pull + commit + push)
  const gitSync = flags.sync ? cmdGitSync({ pull: true, commit: true, push: true }) : null;

  const payload = {
    ok: harvest?.ok !== false && archive?.ok !== false && gitSync?.ok !== false,
    generatedAt: report.generatedAt,
    harvest,
    rework,
    archive,
    gitSync,
    dashboardPath,
    overall: {
      tasks: report.overall.total,
      writeBuilds: report.overall.writeBuildsCount,
      writeQualityCI: report.overall.writeQualityCI,
      reworkCI: report.overall.reworkCI,
      safetyViolations: report.overall.gateFlaggedRuns,
      medianDriverTokens: report.overall.medianDriverTokensPerAccepted,
      medianWorkerTokens: report.overall.medianWorkerTokensPerAccepted,
      overheadPct: report.usage.benchOverheadTokenPct,
    },
    pools: Object.fromEntries(
      Object.entries(report.usageByHarness).map(([h, s]) => [
        h,
        {
          turns: s.net.turns,
          netTokens: s.net.total,
          avgCtxK: s.avgCtxK,
          peakCtxK: s.peakCtxK,
          cacheReadPct: s.cacheReadPct,
          feuProxy: s.net.quotaFeuProxy,
          rlPrimaryPct: s.rateLimitPrimaryPct,
          rlSecondaryPct: s.rateLimitSecondaryPct,
        },
      ]),
    ),
    routingConfidence: advise.routingConfidence,
    activeLessonsCount: advise.activeLessonsCount,
    recommendations: advise.recommendations,
    proposals: evolve.proposals,
  };

  if ((flags.format || "text").toLowerCase() === "json") return payload;

  const o = payload.overall;
  const fmtCI = (ci) =>
    !ci || !ci.n ? "—" : `${fmtPct(ci.ratePct)} [95%CI ${fmtPct(ci.loPct)}-${fmtPct(ci.hiPct)}]${ci.sufficient ? "" : " (n<10)"}`;
  const lines = [
    `=== /surg Maintenance Digest (${payload.generatedAt}) ===`,
    `Harvest:  ${harvest.skipped ? "skipped" : `+${harvest.newTurnsWritten || 0} new turns across ${harvest.filesScanned || 0} log(s) (${harvest.totalShards || 0} shards)`}`,
    `Rework:   ${rework.skipped ? `skipped (${rework.reason})` : `${rework.reworkedCount}/${rework.checkedCount} reworked (${rework.project}, ${rework.windowDays}d)`}`,
    `Quality:  write=${fmtCI(o.writeQualityCI)} | gate_flagged_runs=${o.safetyViolations} | overhead=${o.overheadPct}%`,
    `Medians:  driver=${fmtTok(o.medianDriverTokens)} | worker=${fmtTok(o.medianWorkerTokens)} | routing=${payload.routingConfidence} | lessons=${payload.activeLessonsCount}`,
    ``,
    `-- Pools --`,
  ];
  for (const [h, p] of Object.entries(payload.pools)) {
    const rl = p.rlPrimaryPct != null || p.rlSecondaryPct != null ? ` rl=${p.rlPrimaryPct ?? "—"}%/${p.rlSecondaryPct ?? "—"}%` : "";
    lines.push(
      `  ${h.padEnd(13)} turns=${String(p.turns).padEnd(5)} net=${fmtTok(p.netTokens).padEnd(8)} avg=${String((p.avgCtxK ?? "—") + "k").padEnd(7)} peak=${String((p.peakCtxK ?? "—") + "k").padEnd(7)} cache=${fmtPct(p.cacheReadPct).padEnd(6)} feu=${fmtTok(p.feuProxy)}${rl}`,
    );
  }
  lines.push(``, `-- Action Items --`);
  for (const rec of payload.recommendations) {
    lines.push(`  [${rec.category.toUpperCase()}/${rec.confidence}] ${rec.action}`);
  }
  if (archive) {
    lines.push(
      ``,
      `Archive:  ${archive.ok ? `${archive.archivedYears.length} year(s) -> ${archive.outDir} (${archive.savingsPct}% gzip saved, pruned=${archive.prunedShards.length})` : `FAILED: ${archive.error}`}`,
    );
  }
  if (gitSync) {
    lines.push(`GitSync:  ${gitSync.ok ? gitSync.actions.join(" -> ") : `FAILED at ${gitSync.step}: ${gitSync.stderr || gitSync.error}`}`);
  }
  lines.push(`Dashboard: ${dashboardPath}`);
  process.stdout.write(lines.join("\n") + "\n");
  return null;
}

function cmdDoctor() {
  const store = ensureStoreDirs();
  const { db, corrupt, shardCount } = syncDatabase(store);
  const dbCounts = {
    sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,
    tasks: db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n,
    llm_turns: db.prepare("SELECT COUNT(*) AS n FROM llm_turns").get().n,
    annotations: db.prepare("SELECT COUNT(*) AS n FROM annotations").get().n,
    overhead_turns: db.prepare("SELECT COUNT(*) AS n FROM llm_turns WHERE is_bench_overhead = 1").get().n,
  };
  const projects = db
    .prepare("SELECT DISTINCT project FROM (SELECT project FROM tasks UNION SELECT project FROM llm_turns) WHERE project IS NOT NULL ORDER BY project")
    .all()
    .map((r) => r.project);
  db.close();

  const shards = listShardFiles(store);
  const shardBytes = shards.reduce((s, f) => s + statSync(f).size, 0);
  const dbBytes = existsSync(store.dbPath) ? statSync(store.dbPath).size : 0;
  const baselineFiles = existsSync(store.baselinesDir)
    ? readdirSync(store.baselinesDir).filter((f) => f.endsWith(".json"))
    : [];
  return {
    ok: corrupt.length === 0,
    dataDir: store.dir,
    gitTracked: store.gitTracked,
    gitRoot: store.gitRoot,
    ratesConfigured: existsSync(store.ratesPath),
    dbPath: store.dbPath,
    dbBytes,
    shardCount,
    shardBytes,
    dbCounts,
    corruptCount: corrupt.length,
    baselineSnapshots: baselineFiles.length,
    projectsCount: projects.length,
    projects,
  };
}

function printHelp() {
  process.stdout.write(`surg-bench v3.3 — Zero-overhead git/oracle gates + 1-command offline maintenance & 3-harness telemetry

Simple Offline Command (Run Weekly or Anytime):
  maintain      [--sync] [--archive-before YYYY-MM] [--drive-dir <dir>] [--prune] [--since 30d] [--format text|json]
                Runs harvest + rework + HTML dashboard + health/advice digest (+ optional Drive archive & GitHub sync)

Hot-Path Commands (O(1), used automatically by /surg):
  baseline      --mode <build|probe|judge> [--allow <csv>] [--oracle <csv>] [--require <paths>] [--driver p/m@e] [--worker p/m@e]
  oracle        --run <runId> --cmd "<oracle cmd>" [--tail 20]    Hash-verify & run oracle with clipped tail + temp log
  audit         --run <runId> [--record --outcome <...> --oracle-passed true|false --unresolved-doubts true|false]
  recon         [--cwd <repo>] [--project <p>] [--format text|json]  Budget-capped <=35-line repo snapshot + active gotchas
  capsule       [--latest] [--since <sha|runId>] [--project <p>] [--out <file>] [--decisions "..."] [--risks "..."] [--next "..."]

Advanced / Power Offline Commands:
  archive       --before YYYY-MM [--drive-dir <dir>] [--prune]    Gzip old monthly shards for Google Drive + compact GitHub rollup
  harvest       [--since 7d|30d|all] [--harness all|claude|codex|antigravity] [--force] [--backfill]
  stats         [--by worker|kind|project|version] [--since 7d|30d] [--project <p>] [--format text|json]
  advise        [--project <p>] [--since 30d] [--format text|json]   Wilson-gated routing + context/quota recommendations
  evolve        [--since 30d] [--set <replaySet>] [--format md|json] Weekly evolution digest & human-approved proposals
  report        [--project <p>] [--since 7d|30d] [--harness h] [--model m] [--format text|md|json|csv|html] [--out file]
  lesson        <add|list|retire> [--project <p>] [--rule "..."] [--run <runId>] [--check "<cmd>"] [--id <lessonId>]
  replay        <init|add|record|compare> --set <name> [--id <taskId>] [--base <sha>] [--oracle "<cmd>"] [--variant <v>]
  rework        [--cwd <repo>] [--days 14] [--record]             Check 14-day git rework on accepted /surg runs
  sql           "<SELECT ...>" [--format json|table]
  annotate / record / session-start / session-end / init-store / sync-db / sync-status / git-sync / list / doctor
`);
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    process.exit(0);
  }

  let result;
  if (cmd === "init-store") result = cmdInitStore(positionals, flags);
  else if (cmd === "session-start") result = cmdSessionStart(flags);
  else if (cmd === "session-end") result = cmdSessionEnd(flags);
  else if (cmd === "baseline") result = cmdBaseline(flags);
  else if (cmd === "oracle") result = cmdOracle(flags);
  else if (cmd === "audit") result = cmdAudit(flags);
  else if (cmd === "recon") result = cmdRecon(flags);
  else if (cmd === "capsule") result = cmdCapsule(flags);
  else if (cmd === "record") result = cmdRecord(flags);
  else if (cmd === "annotate") result = cmdAnnotate(flags);
  else if (cmd === "maintain") result = cmdMaintain(flags);
  else if (cmd === "archive") result = cmdArchive(flags);
  else if (cmd === "harvest") result = cmdHarvest(flags);
  else if (cmd === "stats") result = cmdStats(flags);
  else if (cmd === "advise") result = cmdAdvise(flags);
  else if (cmd === "evolve") result = cmdEvolve(flags);
  else if (cmd === "report") result = cmdReport(flags);
  else if (cmd === "lesson") result = cmdLesson(positionals, flags);
  else if (cmd === "replay") result = cmdReplay(positionals, flags);
  else if (cmd === "rework") result = cmdRework(flags);
  else if (cmd === "sql") result = cmdSql(positionals, flags);
  else if (cmd === "sync-db") result = cmdSyncDb(flags);
  else if (cmd === "sync-status") result = cmdSyncStatus();
  else if (cmd === "git-sync") result = cmdGitSync(flags);
  else if (cmd === "list") result = cmdList(flags);
  else if (cmd === "doctor") result = cmdDoctor();
  else {
    process.stderr.write(`Unknown command: ${cmd}\n`);
    process.exit(1);
  }

  if (result !== null && result !== undefined) {
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.ok === false && cmd !== "baseline" && cmd !== "oracle") process.exit(1);
  }
}

main();
