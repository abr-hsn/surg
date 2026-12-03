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

const SCHEMA_VERSION = 2;
const DEFAULT_SKILL_VERSION = "1.1.0";
const IS_WINDOWS = process.platform === "win32";
const USER_CONFIG_PATH = path.join(os.homedir(), ".surg-config.json");

const TEST_INFRA_RE =
  /(^|\/)(conftest\.py|pytest\.ini|setup\.cfg|jest\.config\.[^/]+|vitest\.config\.[^/]+|playwright\.config\.[^/]+|cypress\.config\.[^/]+|package\.json|pyproject\.toml)$/i;

const FORBIDDEN_RULES = [
  { id: "test-skip", re: /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\bpytest\.mark\.xfail\b|\bunittest\.skip\b/ },
  { id: "ts-suppress", re: /@ts-(?:ignore|expect-error|nocheck)\b|eslint-disable(?:-next-line)?\b/ },
  { id: "sleep-hack", re: /\b(?:time\.sleep|asyncio\.sleep|Thread\.sleep)\s*\(|new\s+Promise\s*\([^)]*setTimeout\b/ },
  { id: "empty-catch", re: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/ },
];

const BENCH_CALL_RE = /surg-bench\.mjs/i;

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
      "# Local derived SQLite DB, ephemeral git baselines, and generated reports.\n" +
        "# Only events/*.jsonl and rates.json are git-synced.\n" +
        "*.sqlite\n*.sqlite-wal\n*.sqlite-shm\n*.sqlite-journal\nbaselines/\nreports/\n",
      "utf8",
    );
  }
  return {
    ...info,
    eventsDir,
    baselinesDir,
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

function loadRates(store) {
  if (!existsSync(store.ratesPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(store.ratesPath, "utf8"));
    return raw.models || raw || {};
  } catch {
    return {};
  }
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

  const usd =
    ((turn.input_tokens || 0) * inputRate +
      (turn.cache_read_tokens || 0) * cacheReadRate +
      (cw5m + cwRem) * cacheWrite5mRate +
      cw1h * cacheWrite1hRate +
      outTok * outputRate +
      extraThink * thinkingRate) /
    1_000_000;
  return { cost: Math.round(usd * 1_000_000) / 1_000_000, source: "rates_json" };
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
  source_file TEXT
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
  source_file TEXT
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
  COALESCE(model, '(unknown)') AS model,
  COALESCE(project, '(unknown)') AS project,
  COUNT(*) AS gross_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN 1 ELSE 0 END) AS net_turns,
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
GROUP BY day, harness, model, project
ORDER BY day DESC, gross_total_tokens DESC;

DROP VIEW IF EXISTS v_model_efficiency;
CREATE VIEW v_model_efficiency AS
SELECT
  harness,
  COALESCE(model, '(unknown)') AS model,
  COUNT(*) AS gross_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN 1 ELSE 0 END) AS net_turns,
  SUM(CASE WHEN is_bench_overhead = 1 THEN 1 ELSE 0 END) AS overhead_turns,
  SUM(CASE WHEN is_bench_overhead = 0 THEN input_tokens ELSE 0 END) AS net_input,
  SUM(CASE WHEN is_bench_overhead = 0 THEN cache_read_tokens ELSE 0 END) AS net_cache_read,
  SUM(CASE WHEN is_bench_overhead = 0 THEN cache_write_tokens ELSE 0 END) AS net_cache_write,
  SUM(CASE WHEN is_bench_overhead = 0 THEN output_tokens ELSE 0 END) AS net_output,
  SUM(CASE WHEN is_bench_overhead = 0 THEN thinking_tokens ELSE 0 END) AS net_thinking,
  SUM(CASE WHEN is_bench_overhead = 0 THEN total_tokens ELSE 0 END) AS net_total,
  SUM(CASE WHEN is_bench_overhead = 1 THEN total_tokens ELSE 0 END) AS overhead_total,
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
        estimated_cost_usd, tags_json, note, source_file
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
        ?, ?, ?, ?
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
        estimated_cost_usd, cost_source, source_file
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT(turn_id) DO UPDATE SET
        matched_run_id = COALESCE(excluded.matched_run_id, llm_turns.matched_run_id),
        role_in_run = COALESCE(excluded.role_in_run, llm_turns.role_in_run),
        estimated_cost_usd = COALESCE(excluded.estimated_cost_usd, llm_turns.estimated_cost_usd),
        cost_source = COALESCE(excluded.cost_source, llm_turns.cost_source)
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
  }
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

function matchesAllowlist(relPath, allowlist) {
  const key = cmpKey(relPath);
  for (const entry of allowlist) {
    const a = cmpKey(entry);
    if (a.endsWith("/")) {
      if (key.startsWith(a)) return true;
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
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).replace(/\\/g, "/");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      lineNum = Number(hunk[1]) - 1;
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      lineNum++;
      const body = line.slice(1);
      for (const rule of FORBIDDEN_RULES) {
        if (rule.re.test(body)) {
          hits.push({ file: currentFile, line: lineNum, rule: rule.id, snippet: body.trim().slice(0, 100) });
        }
      }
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
  for (let i = 0; i < lines.length; i++) {
    for (const rule of FORBIDDEN_RULES) {
      if (rule.re.test(lines[i])) {
        hits.push({ file: relPath, line: i + 1, rule: rule.id, snippet: lines[i].trim().slice(0, 100) });
      }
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
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const byMsgId = new Map();
  let fallbackSession = path.basename(filePath, ".jsonl");
  let fallbackCwd = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    if (!raw || !raw.includes('"usage"')) {
      // Quick capture of cwd/sessionId from early lines without full parse cost when possible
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
    for (const block of content) {
      if (block && block.type === "tool_use") {
        toolNames.push(block.name || "unknown");
        if (BENCH_CALL_RE.test(JSON.stringify(block.input || ""))) benchToolCalls++;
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
    // Deduplicate streaming chunks: keep row with highest output_tokens/total_tokens and merge tool names
    if (!prev || totalTok >= prev.total_tokens) {
      const mergedTools = prev ? [...new Set([...prev.tool_names, ...toolNames])] : toolNames;
      const mergedBench = Math.max(prev?.bench_tool_calls || 0, benchToolCalls);
      const cwd = obj.cwd || fallbackCwd;
      byMsgId.set(msgKey, {
        kind: "llm_turn",
        turn_id: `trn_cl_${sha1Hex(`${fallbackSession}|${msgKey}`)}`,
        timestamp: ts,
        harness: "claude",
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
        is_bench_overhead: mergedBench > 0 && mergedBench === mergedTools.length,
      });
    }
  }
  return [...byMsgId.values()];
}

function parseCodexFile(filePath, sinceMs) {
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = null;
  let model = null;
  let effort = null;
  let pendingTools = [];
  let pendingBench = 0;
  let prevTotalSum = 0;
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
      if (obj.payload.base_instructions?.provenance?.model) model = obj.payload.base_instructions.provenance.model;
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
        if (BENCH_CALL_RE.test(String(p.arguments || p.input || ""))) pendingBench++;
      }
      continue;
    }
    if (obj.type === "event_msg" && obj.payload?.type === "token_count" && obj.payload.info) {
      const info = obj.payload.info;
      const last = info.last_token_usage || null;
      const tot = info.total_token_usage || null;
      const currentTotal = tot?.total_tokens ?? 0;
      // Skip duplicate token_count heartbeats with identical total_tokens
      if (tot && currentTotal === prevTotalSum && (!last || (last.total_tokens || 0) === 0)) continue;

      const u = last || tot;
      if (!u) continue;
      const rawInput = u.input_tokens || 0;
      const cacheRead = u.cached_input_tokens || 0;
      const cacheWrite = u.cache_write_input_tokens || 0;
      // OpenAI/Codex input_tokens is inclusive of cached_input_tokens; normalize to uncached input
      const inputTok = Math.max(0, rawInput - cacheRead);
      const outputTok = u.output_tokens || 0;
      const thinkTok = u.reasoning_output_tokens || 0;
      const totalTok = u.total_tokens || inputTok + cacheRead + cacheWrite + outputTok;
      if (tot && currentTotal > prevTotalSum) prevTotalSum = currentTotal;
      if (totalTok === 0) continue;

      const ts = obj.timestamp || null;
      if (!ts) continue;
      if (sinceMs != null && Date.parse(ts) < sinceMs) {
        pendingTools = [];
        pendingBench = 0;
        continue;
      }

      const ordinal = obj.ordinal ?? idx;
      turns.push({
        kind: "llm_turn",
        turn_id: `trn_cx_${sha1Hex(`${sessionId}|${ordinal}|${ts}`)}`,
        timestamp: ts,
        harness: "codex",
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
        is_bench_overhead: pendingBench > 0 && pendingBench === pendingTools.length,
      });
      pendingTools = [];
      pendingBench = 0;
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

function inferProjectFromAgyToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return null;
  for (const tc of toolCalls) {
    const raw = JSON.stringify(tc?.args || tc?.arguments || "");
    const winMatch = /[A-Za-z]:[\\/][^"'\n]+/.exec(raw);
    if (winMatch) {
      const p = winMatch[0].replace(/\\\\/g, "\\");
      const parts = p.split(/[\\/]/).filter(Boolean);
      // Skip system/appdata/skillshare paths when inferring project
      if (!/\.t3\\userdata|AppData\\Roaming\\skillshare/i.test(p) && parts.length >= 2) {
        const devIdx = parts.findIndex((seg) => /^(dev|projects|repos|work|scratch)$/i.test(seg));
        if (devIdx !== -1 && parts[devIdx + 1]) return parts[devIdx + 1];
      }
    }
  }
  return null;
}

function parseAntigravityFile(filePath, sinceMs) {
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  // Conversation ID is the directory name under .../brain/<conv-id>/.system_generated/logs/transcript.jsonl
  const norm = filePath.replace(/\\/g, "/");
  const mConv = /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i.exec(norm);
  const sessionId = mConv ? mConv[1] : path.basename(path.dirname(filePath));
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
    for (const tc of toolCalls) {
      const name = tc?.name || tc?.tool || "unknown";
      toolNames.push(name);
      if (BENCH_CALL_RE.test(JSON.stringify(tc || ""))) benchToolCalls++;
    }
    if (!inferredProject) inferredProject = inferProjectFromAgyToolCalls(toolCalls);

    const { model, effort } = splitModelEffortSuffix(obj.model || null);
    const stepIdx = obj.step_index ?? idx;

    turns.push({
      kind: "llm_turn",
      turn_id: `trn_ag_${sha1Hex(`${sessionId}|${stepIdx}|${ts}`)}`,
      timestamp: ts,
      harness: "antigravity",
      session_id: sessionId,
      project: inferredProject,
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
      is_bench_overhead: benchToolCalls > 0 && benchToolCalls === toolNames.length,
    });
  }
  return turns;
}

function defaultHarnessRoots(flags) {
  const home = os.homedir();
  const claudeRoots = flags["claude-dir"] ? [path.resolve(flags["claude-dir"])] : [path.join(home, ".claude", "projects")];
  const codexRoots = flags["codex-dir"] ? [path.resolve(flags["codex-dir"])] : [path.join(home, ".codex", "sessions")];
  const agyRoots = flags["antigravity-dir"]
    ? [path.resolve(flags["antigravity-dir"])]
    : [path.join(home, ".t3", "userdata", "providers", "antigravity"), path.join(home, ".gemini", "antigravity", "brain")];
  return { claudeRoots, codexRoots, agyRoots };
}

function matchTurnToTaskRun(turn, taskWindows) {
  const tsMs = Date.parse(turn.timestamp);
  if (!Number.isFinite(tsMs)) return { matched_run_id: null, role_in_run: "standalone" };
  for (const w of taskWindows) {
    if (tsMs >= w.startMs - 2000 && tsMs <= w.endMs + 2000) {
      // Optional project check when both are known
      if (w.project && turn.project && w.project.toLowerCase() !== turn.project.toLowerCase()) continue;
      const isWorker =
        w.worker_model && turn.model && turn.model.toLowerCase().includes(w.worker_model.toLowerCase());
      const isDriver =
        w.driver_model && turn.model && turn.model.toLowerCase().includes(w.driver_model.toLowerCase());
      const role = isWorker && !isDriver ? "worker" : isDriver && !isWorker ? "driver" : w.mode === "inline" ? "driver" : "worker";
      return { matched_run_id: w.run_id, role_in_run: role };
    }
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

  let baseSha = stash.stdout.trim();
  const cleanTracked = baseSha.length === 0;
  if (cleanTracked) {
    const head = git(["rev-parse", "--verify", "HEAD"], repo.repoRoot);
    if (head.status !== 0 || !head.stdout.trim()) {
      return { ok: false, reason: "unborn_repo", stderr: head.stderr.trim(), recommendation: "stay_inline" };
    }
    baseSha = head.stdout.trim();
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

  const outOfAllowlist =
    snap.mode === "probe" ? allTouched : allTouched.filter((p) => !matchesAllowlist(p, snap.allowlist || []));

  const testInfraTouched =
    snap.mode === "probe"
      ? []
      : allTouched.filter((p) => TEST_INFRA_RE.test(p) && !matchesAllowlist(p, snap.allowlist || []));

  let forbiddenHits = [];
  if (snap.mode !== "probe" && allTouched.length > 0) {
    const diffRes = git(["diff", "-U0", "--no-color", snap.baseSha], repoRoot);
    if (diffRes.status === 0 && diffRes.stdout) forbiddenHits.push(...scanDiffForForbidden(diffRes.stdout));
    for (const rel of [...newUntrackedFiles, ...modifiedPreExistingUntracked]) {
      forbiddenHits.push(...scanFileForForbidden(rel, path.join(repoRoot, rel)));
    }
  }

  const linesAdded = trackedDelta.linesAdded + newFileLines;
  const linesRemoved = trackedDelta.linesRemoved;
  const clean = allTouched.length === 0 && !indexMutated;
  const passGates =
    snap.mode === "probe"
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

  let recordedEventId = null;
  if (flags.record) {
    const rec = cmdRecord({ ...flags, run: runId, cwd: repoRoot });
    recordedEventId = rec.eventId || null;
  }

  return {
    ok: true,
    runId,
    mode: snap.mode,
    baseSha: snap.baseSha,
    recordedEventId,
    ...auditResult,
  };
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
    tags: parseCsv(flags.tags),
    note: flags.note || null,
  });

  return {
    ok: true,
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

function cmdHarvest(flags) {
  const store = ensureStoreDirs();
  const { db } = syncDatabase(store);
  const rates = loadRates(store);
  const sinceMs = flags.since && flags.since !== "all" ? parseSince(flags.since) : null;
  const harnessFilter = (flags.harness || "all").toLowerCase();
  const force = Boolean(flags.force);

  // Load existing turn_ids and task time windows from SQLite
  const existingIds = new Set(db.prepare("SELECT turn_id FROM llm_turns").all().map((r) => r.turn_id));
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
    filesFound: sources.length,
    filesScanned: 0,
    filesSkippedUnchanged: 0,
    newTurnsWritten: 0,
    byHarness: { claude: 0, codex: 0, antigravity: 0 },
    overheadTurnsDetected: 0,
    matchedToRuns: 0,
  };

  // Group new writes by monthly shard to minimize fs calls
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
        else if (src.harness === "antigravity") parsed = parseAntigravityFile(src.path, sinceMs);
      } catch {
        continue;
      }

      for (const turn of parsed) {
        if (existingIds.has(turn.turn_id)) continue;
        existingIds.add(turn.turn_id);

        const match = matchTurnToTaskRun(turn, taskWindows);
        const priced = estimateTurnCostUsd(turn, rates);
        const record = {
          schema_version: SCHEMA_VERSION,
          ...turn,
          matched_run_id: match.matched_run_id,
          role_in_run: match.role_in_run,
          estimated_cost_usd: priced.cost,
          cost_source: priced.source,
        };

        const shardPath = currentShardPath(store.eventsDir, record.timestamp);
        if (!shardBuffers.has(shardPath)) shardBuffers.set(shardPath, []);
        shardBuffers.get(shardPath).push(JSON.stringify(record));

        stats.newTurnsWritten++;
        stats.byHarness[src.harness]++;
        if (record.is_bench_overhead) stats.overheadTurnsDetected++;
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

  // Flush new turns to git-tracked monthly JSONL shards and sync SQLite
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
  const byMode = { inline: 0, probe: 0, build: 0, review_fix: 0 };
  for (const t of tasks) byMode[t.mode] = (byMode[t.mode] || 0) + 1;

  const builds = tasks.filter((t) => t.mode === "build");
  const buildFirstPass = builds.filter((t) => t.outcome === "accepted" && (t.strikes_write || 0) === 0).length;
  const step0Stops = builds.filter((t) => t.outcome === "step0_stop" || (t.step0_stops || 0) > 0).length;
  const escalations = tasks.filter((t) => t.outcome === "escalated_inline" || (t.strikes_write || 0) > 0).length;
  const providerErrors = tasks.filter((t) => t.outcome === "provider_error").length;

  const allowlistViolations = tasks.reduce((s, t) => s + (t.allowlist_violations || 0), 0);
  const oracleTampers = tasks.filter((t) => t.oracle_tampered).length;
  const forbiddenCatches = tasks.reduce((s, t) => s + (t.forbidden_hits || 0), 0);
  const unresolvedDoubts = tasks.filter((t) => t.unresolved_doubts).length;

  const annotatedReg = tasks.filter((t) => t.regression === 0 || t.regression === 1);
  const regressions = annotatedReg.filter((t) => t.regression === 1).length;
  const qualities = tasks.map((t) => t.quality).filter((q) => typeof q === "number");

  const durations = tasks.map((t) => t.duration_ms).filter((x) => typeof x === "number").sort((a, b) => a - b);
  const toolOverheadMs = tasks.map((t) => t.tool_elapsed_ms).filter((x) => typeof x === "number").sort((a, b) => a - b);
  const buildLines = builds
    .map((t) => (t.lines_added || 0) + (t.lines_removed || 0))
    .filter((x) => x > 0)
    .sort((a, b) => a - b);

  const totalLinesAdded = tasks.reduce((s, t) => s + (t.lines_added || 0), 0);
  const totalLinesRemoved = tasks.reduce((s, t) => s + (t.lines_removed || 0), 0);
  const costRuns = tasks.filter((t) => typeof t.effective_cost_usd === "number");
  const totalCostUsd = costRuns.reduce((s, t) => s + t.effective_cost_usd, 0);

  return {
    total,
    byMode,
    buildsCount: builds.length,
    buildFirstPassPct: pct(buildFirstPass, builds.length),
    step0StopPct: pct(step0Stops, builds.length),
    escalationPct: pct(escalations, builds.length),
    providerErrors,
    allowlistViolations,
    oracleTampers,
    forbiddenCatches,
    unresolvedDoubts,
    regressionsCount: regressions,
    regressionAnnotatedCount: annotatedReg.length,
    regressionPct: pct(regressions, annotatedReg.length),
    avgQuality: qualities.length ? Math.round((qualities.reduce((a, b) => a + b, 0) / qualities.length) * 100) / 100 : null,
    medianDurationMs: percentile(durations, 50),
    p90DurationMs: percentile(durations, 90),
    medianToolOverheadMs: percentile(toolOverheadMs, 50),
    medianBuildLines: percentile(buildLines, 50),
    totalLinesAdded,
    totalLinesRemoved,
    costLoggedRuns: costRuns.length,
    totalCostUsd: costRuns.length ? Math.round(totalCostUsd * 10000) / 10000 : null,
  };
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
  };
  const overhead = { turns: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, total: 0, costUsd: 0 };

  for (const u of turns) {
    if (u.is_bench_overhead) {
      overhead.turns++;
      overhead.input += u.input_tokens || 0;
      overhead.cacheRead += u.cache_read_tokens || 0;
      overhead.cacheWrite += u.cache_write_tokens || 0;
      overhead.output += u.output_tokens || 0;
      overhead.thinking += u.thinking_tokens || 0;
      overhead.total += u.total_tokens || 0;
      overhead.costUsd += u.estimated_cost_usd || 0;
    } else {
      net.turns++;
      net.input += u.input_tokens || 0;
      net.cacheRead += u.cache_read_tokens || 0;
      net.cacheWrite += u.cache_write_tokens || 0;
      net.cacheWrite5m += u.cache_write_5m_tokens || 0;
      net.cacheWrite1h += u.cache_write_1h_tokens || 0;
      net.output += u.output_tokens || 0;
      net.thinking += u.thinking_tokens || 0;
      net.thinkingChars += u.thinking_chars || 0;
      net.total += u.total_tokens || 0;
      if (u.estimated_cost_usd != null) {
        net.costUsd += u.estimated_cost_usd;
        net.pricedTurns++;
      }
    }
  }

  const grossTotal = net.total + overhead.total;
  const netInputPool = net.input + net.cacheRead + net.cacheWrite;
  net.costUsd = Math.round(net.costUsd * 10000) / 10000;
  overhead.costUsd = Math.round(overhead.costUsd * 10000) / 10000;

  return {
    grossTurns: net.turns + overhead.turns,
    grossTokens: grossTotal,
    net,
    overhead,
    cacheReadPct: pct(net.cacheRead, netInputPool),
    thinkingSharePct: pct(net.thinking, net.output),
    benchOverheadTokenPct: grossTotal > 0 ? Math.round((overhead.total / grossTotal) * 10000) / 100 : 0,
    benchOverheadTurnPct: pct(overhead.turns, net.turns + overhead.turns),
  };
}

function buildDiagnostics(overall, usage, byWorker, byTaskKind) {
  const notes = [];
  if (overall.total < 5 && usage.grossTurns < 20) {
    notes.push({
      severity: "info",
      code: "small-sample",
      message: `Collected ${overall.total} /surg task(s) and ${usage.grossTurns} LLM turn(s) — accumulate >= 15-20 /surg tasks across projects before tuning thresholds.`,
    });
  }
  if (usage.grossTurns >= 10 && usage.benchOverheadTokenPct > 2.0) {
    notes.push({
      severity: "alert",
      code: "bench-overhead-too-high",
      message: `surg-bench overhead is ${usage.benchOverheadTokenPct}% of gross tokens (${usage.overhead.turns} overhead turns). Eliminate any unnecessary CLI invocations during active turns.`,
    });
  } else if (usage.grossTurns >= 10) {
    notes.push({
      severity: "ok",
      code: "low-bench-overhead",
      message: `Benchmark overhead is ${usage.benchOverheadTokenPct}% of gross tokens (${usage.overhead.turns}/${usage.grossTurns} turns) — zero-pollution target met.`,
    });
  }
  if (usage.net.turns >= 20 && usage.cacheReadPct != null && usage.cacheReadPct < 50) {
    notes.push({
      severity: "warn",
      code: "low-cache-hit-rate",
      message: `Overall prompt cache-read share is ${usage.cacheReadPct}% (n=${usage.net.turns} turns). Check for frequent cold spawns or unstable prompt prefixes.`,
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
  if (overall.buildsCount >= 5 && overall.buildFirstPassPct != null && overall.buildFirstPassPct < 70) {
    notes.push({
      severity: "warn",
      code: "low-build-first-pass",
      message: `Build first-pass acceptance is ${overall.buildFirstPassPct}% (n=${overall.buildsCount}). Tighten upfront specs/invariants or raise default worker effort.`,
    });
  }
  if (overall.buildsCount >= 5 && overall.step0StopPct != null && overall.step0StopPct > 25) {
    notes.push({
      severity: "warn",
      code: "high-step0-stops",
      message: `Step-0 stop rate is ${overall.step0StopPct}% (n=${overall.buildsCount}). Upfront caller/interface recon is missing dependencies.`,
    });
  }
  if (overall.buildsCount >= 5 && overall.medianBuildLines != null && overall.medianBuildLines < 25) {
    notes.push({
      severity: "warn",
      code: "micro-delegation",
      message: `Median Build diff is only ${overall.medianBuildLines} lines. Raise inline threshold so small edits stay warm in Driver context.`,
    });
  }
  if (overall.allowlistViolations > 0 || overall.oracleTampers > 0 || overall.forbiddenCatches > 0) {
    notes.push({
      severity: "alert",
      code: "gate-catches",
      message: `Safety gates caught ${overall.allowlistViolations} allowlist violation(s), ${overall.oracleTampers} oracle tamper(s), and ${overall.forbiddenCatches} forbidden-move hit(s).`,
    });
  }
  for (const [worker, stats] of Object.entries(byWorker)) {
    if (stats.buildsCount >= 4 && stats.buildFirstPassPct != null && stats.buildFirstPassPct < 60) {
      notes.push({
        severity: "warn",
        code: "weak-worker-tier",
        message: `Worker ${worker} has ${stats.buildFirstPassPct}% first-pass Build acceptance (n=${stats.buildsCount}).`,
      });
    }
  }
  for (const [kind, stats] of Object.entries(byTaskKind)) {
    if (stats.buildsCount >= 4 && stats.escalationPct != null && stats.escalationPct > 40) {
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

  const sessionsCount = db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n;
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
    `Usage (NET):      turns=${u.net.turns} | total=${fmtTok(u.net.total)} (in=${fmtTok(u.net.input)}, cache_read=${fmtTok(u.net.cacheRead)} [${fmtPct(u.cacheReadPct)}], cache_write=${fmtTok(u.net.cacheWrite)}, out=${fmtTok(u.net.output)}, think=${fmtTok(u.net.thinking)}) | est_cost=${fmtUsd(u.net.pricedTurns ? u.net.costUsd : null)}`,
  );
  out.push(
    `Usage (OVERHEAD): turns=${u.overhead.turns} (${fmtPct(u.benchOverheadTurnPct)}) | tokens=${fmtTok(u.overhead.total)} (${u.benchOverheadTokenPct}% of gross) | med_cli_runtime=${fmtMs(o.medianToolOverheadMs)}`,
  );
  if (o.total > 0) {
    out.push(
      `/surg Tasks: inline=${o.byMode.inline || 0} | probe=${o.byMode.probe || 0} | build=${o.byMode.build || 0} | 1st-pass=${fmtPct(o.buildFirstPassPct)} | step0=${fmtPct(o.step0StopPct)} | escal=${fmtPct(o.escalationPct)} | med=${fmtMs(o.medianDurationMs)} | loc=+${o.totalLinesAdded}/-${o.totalLinesRemoved}`,
    );
    out.push(
      `Safety Gates: allowlist=${o.allowlistViolations} | oracle_tamper=${o.oracleTampers} | forbidden=${o.forbiddenCatches} | doubts=${o.unresolvedDoubts}`,
    );
  }

  const addUsageSection = (title, obj) => {
    const entries = Object.entries(obj);
    if (!entries.length) return;
    out.push(`\n-- ${title} --`);
    for (const [k, s] of entries.slice(0, 15)) {
      out.push(
        `  ${k.padEnd(36)} turns=${String(s.net.turns).padEnd(5)} net=${fmtTok(s.net.total).padEnd(8)} cache=${fmtPct(s.cacheReadPct).padEnd(6)} out=${fmtTok(s.net.output).padEnd(7)} think=${fmtTok(s.net.thinking).padEnd(7)} ovhd=${String(s.benchOverheadTokenPct + "%").padEnd(6)} cost=${fmtUsd(s.net.pricedTurns ? s.net.costUsd : null)}`,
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
    `- **Net Usage:** ${u.net.turns} turns · **${fmtTok(u.net.total)}** tokens (in: ${fmtTok(u.net.input)}, cache read: ${fmtTok(u.net.cacheRead)} [${fmtPct(u.cacheReadPct)}], cache write: ${fmtTok(u.net.cacheWrite)}, out: ${fmtTok(u.net.output)}, thinking: ${fmtTok(u.net.thinking)}) · Est. cost: ${fmtUsd(u.net.pricedTurns ? u.net.costUsd : null)}`,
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
    <div class="kpi"><div class="l">Net Est. Cost</div><div class="v">${fmtUsd(u.net.pricedTurns ? u.net.costUsd : null)}</div></div>
    <div class="kpi"><div class="l">/surg Tasks</div><div class="v">${o.total}</div></div>
    <div class="kpi"><div class="l">Build 1st-Pass</div><div class="v">${fmtPct(o.buildFirstPassPct)}</div></div>
    <div class="kpi"><div class="l">Gate Catches</div><div class="v">${o.allowlistViolations + o.oracleTampers + o.forbiddenCatches}</div></div>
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
  process.stdout.write(`surg-bench — Zero-overhead git gate + 3-harness usage harvester + git-synced SQLite DB

Hot-Path Commands (O(1), never touch SQLite or logs):
  baseline      --mode <build|probe> [--allow <csv>] [--oracle <csv>] [--driver p/m@e] [--worker p/m@e] [--task-kind k]
  audit         --run <runId> [--record --outcome <...> --oracle-passed true|false --unresolved-doubts true|false]

Offline Telemetry & Analytics Commands (run out-of-band):
  harvest       [--since 7d|30d|all] [--harness all|claude|codex|antigravity] [--force]
  report        [--project <p>] [--since 7d|30d] [--harness h] [--model m] [--format text|md|json|csv|html] [--out file]
  sql           "<SELECT ...>" [--format json|table]   (tables: sessions, tasks, llm_turns, annotations; views: v_tasks, v_daily_usage, v_model_efficiency)
  annotate      (--id <eventId> | --run <runId>) [--regression true|false] [--quality 1-5] [--cost-usd <n>] [--note <str>]
  record        Log standalone task manually (auto-enriches from --run if present)
  session-start / session-end
  init-store    <dir>                                  Pin default telemetry repo directory in ~/.surg-config.json
  sync-db       [--rebuild]                            Rebuild/sync surg.sqlite from events/*.jsonl
  sync-status                                          Git sync status of telemetry repo
  git-sync      [--pull] [--commit] [--push] [-m msg]  Explicitly sync telemetry shards via git
  list / doctor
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
  else if (cmd === "audit") result = cmdAudit(flags);
  else if (cmd === "record") result = cmdRecord(flags);
  else if (cmd === "annotate") result = cmdAnnotate(flags);
  else if (cmd === "harvest") result = cmdHarvest(flags);
  else if (cmd === "report") result = cmdReport(flags);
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
    if (result.ok === false && cmd !== "baseline") process.exit(1);
  }
}

main();
