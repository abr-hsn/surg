#!/usr/bin/env node
/**
 * deep-research.mjs — Zero-dependency Gemini Deep Research runner via Google's
 * official Interactions REST API (v1beta/interactions).
 *
 * Uses your Google AI Pro $10/mo AI Studio credits (set GEMINI_API_KEY).
 *
 * Usage:
 *   node skills/surg/scripts/deep-research.mjs \
 *     --prompt-file docs/research/gemini-deep-research-prompt.md \
 *     --out docs/research/gemini-deep-research-report.md \
 *     --agent deep-research-max-preview-04-2026
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const API_REVISION = "2026-05-20";

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) continue;
    const eq = t.indexOf("=");
    if (eq !== -1) {
      flags[t.slice(2, eq)] = t.slice(eq + 1);
    } else {
      const k = t.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[k] = true;
      else {
        flags[k] = next;
        i++;
      }
    }
  }
  return flags;
}

function extractPrompt(filePath) {
  const text = readFileSync(filePath, "utf8");
  const marker = "## Prompt (Copy Everything Below This Line)";
  return text.includes(marker) ? text.split(marker, 2)[1].trim() : text.trim();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const promptFile = path.resolve(flags["prompt-file"] || path.join(REPO_ROOT, "docs", "research", "gemini-deep-research-prompt.md"));
  const outFile = path.resolve(flags.out || path.join(REPO_ROOT, "docs", "research", "gemini-deep-research-report.md"));
  const agent = String(flags.agent || "deep-research-max-preview-04-2026");
  const pollSec = Math.max(5, Number(flags["poll-seconds"] || 15));

  if (!existsSync(promptFile)) {
    process.stderr.write(`Error: prompt file not found: ${promptFile}\n`);
    process.exit(1);
  }
  const prompt = extractPrompt(promptFile);

  if (flags["dry-run"]) {
    process.stdout.write(JSON.stringify({ ok: true, dryRun: true, agent, promptChars: prompt.length, promptFile, outFile }) + "\n");
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    process.stderr.write(
      "GEMINI_API_KEY is not set. Claim your $10/mo AI Studio credit at https://aistudio.google.com,\n" +
        "set GEMINI_API_KEY, or paste docs/research/gemini-deep-research-prompt.md directly into\n" +
        "Gemini App -> Deep Research (included in Google AI Pro).\n",
    );
    process.exit(2);
  }

  const headers = {
    "Content-Type": "application/json",
    "Api-Revision": API_REVISION,
    "x-goog-api-key": apiKey,
  };

  const createRes = await fetch(BASE_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agent,
      input: prompt,
      tools: [{ type: "google_search" }],
      background: true,
    }),
  });
  if (!createRes.ok) {
    process.stderr.write(`Create failed (${createRes.status}): ${await createRes.text()}\n`);
    process.exit(1);
  }
  const created = await createRes.json();
  const id = created.id || String(created.name || "").replace(/^interactions\//, "");
  if (!id) {
    process.stderr.write(`Unexpected response (no interaction id): ${JSON.stringify(created)}\n`);
    process.exit(1);
  }
  process.stderr.write(`Started Gemini Deep Research interaction: ${id} (agent=${agent})\n`);

  while (true) {
    await sleep(pollSec * 1000);
    const pollRes = await fetch(`${BASE_URL}/${encodeURIComponent(id)}`, { headers });
    if (!pollRes.ok) {
      process.stderr.write(`Poll failed (${pollRes.status}): ${await pollRes.text()}\n`);
      process.exit(1);
    }
    const data = await pollRes.json();
    if (data.status === "completed") {
      const outputs = Array.isArray(data.outputs) ? data.outputs : [];
      const chunks = outputs.map((o) => o?.text).filter(Boolean);
      if (!chunks.length && Array.isArray(data.steps) && data.steps.length) {
        const last = data.steps[data.steps.length - 1];
        for (const p of last?.content || []) if (p?.text) chunks.push(p.text);
      }
      const report = chunks.join("\n\n").trim();
      mkdirSync(path.dirname(outFile), { recursive: true });
      writeFileSync(outFile, report + "\n", "utf8");
      process.stdout.write(JSON.stringify({ ok: true, id, agent, outFile, chars: report.length }) + "\n");
      return;
    }
    if (data.status === "failed" || data.status === "cancelled") {
      process.stderr.write(`Deep Research ${data.status}: ${JSON.stringify(data.error || data)}\n`);
      process.exit(1);
    }
    process.stderr.write(".");
  }
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});
