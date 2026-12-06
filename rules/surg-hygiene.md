# surg Token Hygiene (Optional Standalone Snippet)

- When the `surg` MCP server is available, prefer `code_outline` + `read_slice` over reading entire large files, `search_compact` over wide greps, and `run_compact` for noisy build/test commands.
- Check `session_pulse` at batch boundaries; when context reaches `>= 85k` or `>= 25` turns (or a cliff/cache alarm fires), pause and offer `rotate` to hand off via State Capsule into a fresh Ready/Idle thread.
