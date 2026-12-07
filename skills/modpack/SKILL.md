---
name: modpack
description: Check agy-modpack feature switches, key variable approvals, receipts, and diagnostics, change persistent config options safely, or run a live connection probe. Use when the user asks to configure, inspect, enable, disable, or diagnose agy-modpack.
---

# `agy-modpack` Control & Diagnostics

Manage the 14 opt-in `agy-modpack` features cleanly using MCP tools (`modpack_status`, `modpack_config`, `modpack_probe`) or CLI commands (`node ./dist/cli.mjs ...`).

## Common Workflows

### 1. Inspect status, keys, receipts, and config issues
Call MCP tool `modpack_status` (or run `node dist/cli.mjs status`).
- Shows each feature switch (`on` / `off` / `failed` / `fell back`).
- Shows `key_variables` approvals without ever revealing key values.
- Reports any invalid option issues (invalid values fall back to safe defaults).

### 2. Enable, disable, tune, or reset options
Call MCP tool `modpack_config`:
- Read all or one key: `{"action": "get"}` or `{"action": "get", "key": "stop_gate"}`.
- Update an option: `{"action": "set", "key": "<key>", "value": <boolean|number|string>}`.
  - Note: secret keys (`*_key`) are never stored in `config.json`. Export the environment variable and add its name (e.g. `OPENROUTER_API_KEY`) to `key_variables` instead.
  - Note: dependent features require their prerequisite on first (`diagram_check` requires `diagrams=true`).
- Reset one key or everything: `{"action": "reset", "key": "<key>"}` or `{"action": "reset"}`.

After mutating configuration via `modpack_config`, the MCP server emits `notifications/tools/list_changed` so conditional tools (`ask_model`, `check_diagram`, `review_prepare`, `review_submit`, `omfg_validate`, `omfg_save`, `decisions_list`, `decisions_delete`) appear or disappear immediately.

### 3. Connection probe (paid calls)
Only run `modpack_probe` with `{"confirm": true}` AFTER explicit user confirmation, because probing sends one live API request to each active judge and provider route.
