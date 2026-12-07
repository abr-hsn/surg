# surg Token Hygiene (Optional Standalone Snippet)

- When the `surg` MCP server is available, prefer `code_outline` + `read_slice` over reading entire large files, `search_compact` over wide greps, and `run_compact` for noisy build/test commands.
- Check `session_pulse` at batch boundaries (and heed passive `[SURG PULSE RED]` footers); when status hits red (`>= 85k` ctx / `>= 75k` Codex / `>= 25` turns, or `+65k` growth on high-startup harnesses) or a cliff/cache alarm fires, pause and offer `rotate` (opens Ready/Idle thread) or `rotate <instructions>` (auto-runs in the new thread) via State Capsule.
