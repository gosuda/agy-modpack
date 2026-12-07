---
name: decisions
description: Inspect or delete long-lived architectural, product, and style decisions stored by decision_memory for this workspace. Use for /decisions or /decisions delete <id>.
---

# Decision Memory (`/decisions`)

Manages durable project decisions extracted automatically across turns and injected at session start (`## Project decisions`).

## Prerequisites
- `decision_memory` must be enabled (`modpack_config` `{"action": "set", "key": "decision_memory", "value": true}`).

## Commands

- **List decisions**: Call MCP tool `decisions_list` (with `workspaceRoot` if needed).
  Returns each saved decision grouped under `Architecture`, `Product`, and `Style` with its 6-hex identifier, plus queue / failure status.
- **Delete a decision**: Call MCP tool `decisions_delete` with `{"id": "<6-hex-id>"}`.
  Note: running sessions keep the decisions loaded at `SessionStart`; deletions take effect on the next session.
