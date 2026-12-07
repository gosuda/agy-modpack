---
name: omfg
description: Draft, validate, and save a permanent pattern or judged rule in omfg_rule_dir when recurring agent mistakes need deterministic or classifier enforcement. Use when the user expresses recurring frustration (/omfg) or asks to create a rule.
---

# Rule Authoring (`/omfg`)

Turns a recurring workflow or coding annoyance from the current conversation into a permanent Markdown rule loaded by `stream_rules` or `judged_rules`.

## Prerequisites
- `omfg` must be enabled (`modpack_config` `{"action": "set", "key": "omfg", "value": true}`), plus `stream_rules=true` and/or `judged_rules=true` for active runtime enforcement.

## Workflow

1. **Diagnose the recurring behavior**: Identify the exact output surface:
   - `text`: assistant prose replies
   - `tool`: every tool call
   - `tool:<name>(<glob>)`: canonical aliases `edit`, `write`, `bash`, `read`, `grep`, `glob` or native tool names (`edit_file`, `run_command`, `write_file`), optionally scoped by path glob (e.g. `tool:write(*.ts)`).

2. **Choose trigger kind**:
   - **Prefer `condition`** (RE2 regex array — free, zero network calls, can refuse bad tool calls in `PreToolUse`). Remember RE2 has no lookaround and no backreferences, and backslashes inside JSON must be escaped (`"\\\\beval\\\\s*\\\\("`).
   - **Use `question` only when semantics matter** (classifier judge evaluates natural-language yes/no question after output completes; yes MUST indicate rule violation). Add a `condition` prefilter whenever a literal cue exists.

3. **Validate before saving**: Call MCP tool `omfg_validate` with a JSON object string holding:
   - `name` (kebab-case)
   - `description` (one-line summary)
   - `scope` (narrow string or string array)
   - `condition` and/or `question`
   - `body` (concise corrective markdown)

4. **Save & confirm**: Call `omfg_save` with the validated `draft` JSON string to write `<name>.md` into `omfg_rule_dir`. Report the saved path and rule kind.
