# surg (v3.3)

Always-on token-compression MCP server, dynamic single- or multi-provider T3 Code Driver/Worker orchestration, 1-word Ready/Idle State Capsule rotation, and 1-command 3-harness usage telemetry (**Claude Code**, **OpenAI Codex**, and **Google Antigravity**).

> **New here?** Open the standalone single-page User Manual in any browser: **[docs/user-manual.html](docs/user-manual.html)**

## What's Inside

| Component | Path | Purpose |
|---|---|---|
| **Always-On MCP Server** | `skills/surg/scripts/surg-mcp.mjs` | Zero-dependency stdio MCP server (471-token footprint): `code_outline`, `read_slice`, `search_compact`, `run_compact` (reversible failure diagnostics + temp raw logs), `session_pulse` (EOQ 55k/85k + `<70%` cache-thrash + 272k/100k cliff + Carbon-3× alarms), `surg_gate` |
| **Active `/surg` Skill** | `skills/surg/SKILL.md` + `skills/surg/references/worker.md` | T3 Code Driver/Worker acceleration: auto-detects **single-pool** or **multi-pool** topology, safe parallel `Probe`/`worktree` `Build`, 1-word Ready/Idle `rotate` + `/surg resume`, `--require` Step-0 pre-flight, clipped hash-locked oracles, anti-reward-hacking audit, Strong-Judge Asymmetry |
| **Telemetry & Maintenance Engine** | `skills/surg/scripts/surg-bench.mjs` | Node 24+ built-in `node:sqlite` + `node:zlib` engine: 1-command `maintain [--sync]` (harvest + rework + HTML dashboard + advice digest + optional GitHub sync & Google Drive `.jsonl.gz` cold archive) |
| **User Manual** | `docs/user-manual.html` | Self-contained single-page interactive HTML manual (light/dark mode, copy buttons, inline SVG diagrams) |
| **Optional MCP Hygiene Snippet** | `rules/surg-hygiene.md` | Tiny 5-line standalone rule snippet for setups without [`abstack`](https://github.com/abr-hsn/abstack) `scal` rules |

> Note: There is intentionally **no** root `plugin.json` so Codex does not bypass `.codex-plugin/plugin.json` hooks (`openai/codex#39895`), and Antigravity loads `.antigravity-plugin/plugin.json` directly.

## Quick Install (Skillshare)

```bash
skillshare install abr-hsn/surg --track --name surg -g
skillshare sync -g
```

Register `skills/surg/scripts/surg-mcp.mjs` as an MCP server (via Skillshare `skillshare sync mcp -g` and T3 Code MCP settings), point to your private telemetry directory, and check health:

```bash
node skills/surg/scripts/surg-bench.mjs init-store /path/to/abstack-telemetry
node skills/surg/scripts/surg-bench.mjs doctor
```

## Everyday Commands

- **In chat (T3 Code):** `/surg` · `/surg <model> <effort>` · `rotate` (opens Ready/Idle fresh thread & settles old one) · `rotate <instructions>` (launches fresh thread and goes ahead immediately) · `/surg resume` · `surg off`
- **Offline (weekly):**
  ```bash
  # Harvest all 3 harnesses + rework check + HTML dashboard + concise health digest
  node skills/surg/scripts/surg-bench.mjs maintain --sync

  # Yearly Google Drive cold archive (gzips old monthly shards + keeps compact GitHub rollup)
  node skills/surg/scripts/surg-bench.mjs maintain --archive-before 2027-01 --drive-dir "G:/My Drive/surg-telemetry-archive" --prune --sync
  ```

## Companion Stack

Personal coding-craft rules (`scal`, `code`, `debug`, `verify`) live separately in **[abr-hsn/abstack](https://github.com/abr-hsn/abstack)**. `surg` works cleanly with or without `abstack`.

## License

MIT — see [LICENSE](LICENSE).
