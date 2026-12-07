# agy-modpack

Antigravity (`agy` 1.5.25+) plugin providing 14 opt-in guardrails, external model routes, rule enforcement, diagram tooling, and memory features, ported from `claude-code-modpack`.

- **Default-off**: all 14 features default to `false`. On a fresh install, hooks perform zero HTTP calls and zero blocks.
- **Zero-dependency runtime**: bundled with Bun into four Node 24 ESM entrypoints (`dist/{hook,worker,mcp,cli}.mjs`) using vendored `valibot`, `re2js`, and `nomnoml`.
- **Single outbound gate**: every text sent to a judge or external provider route passes `Outbound.redact()` (`src/core/outbound.ts`) before leaving the process.

## Install (Local Antigravity)

### Prerequisites

- `agy` (`1.5.25+`)
- `node` (`24+`)
- `bun` (required to build `dist/*.mjs` and run verification/tests)
- Optional: `d2` on `PATH` for D2 validation/rendering (`nomnoml` is vendored and works offline)
- Optional: `git` on `PATH` for `/prio-review`

### One-liner

```agy plugin install https://github.com/gosuda/agy-modpack```

### Build, validate, and install (advanced)

```sh
./scripts/build.sh
agy plugin validate --strict /path/to/agy-modpack
agy plugin install /path/to/agy-modpack
```

Inspect status or switch features on via MCP (`modpack_status`, `modpack_config`) or CLI:

```sh
node ./dist/cli.mjs status
node ./dist/cli.mjs config set <key> true
```

Plugin state and `config.json` live under `$AGY_MODPACK_DATA_DIR`, `$PLUGIN_DATA`, or `~/.gemini/antigravity-cli/plugin_data/agy-modpack`.

## Opt-In Features & Configuration Keys

All 14 features default to `false`. When a feature is `false`, its hooks and conditional MCP tools stay inactive.

### 14 Opt-In Features

| Feature ID | Default | Dependency | External traffic | Behavior & limits |
|---|---|---|---|---|
| `stop_gate` | `false` | — | Judge (`judge_backend`) | Runs on `Stop` (`NO_TOOL_CALL`, `continuationActive` false); blocks once (`decision: continue`) if any scored dimension reaches defect risk `>= 0.90`. Skips cleanly on missing key or judge error. |
| `edit_scorecard` | `false` | — | Judge (`judge_backend`) | Scores file edits (`each-edit` on `PreToolUse` with 8s hold, or `turn-end` on `Stop`). Refuses on `FAIL` (`>= 0.70`); repeating the exact same call unchanged bypasses once via `Overrides`. |
| `plan_scorecard` | `false` | — | Judge (`judge_backend`) | Scores approved plans on `exit_plan_mode` / `ExitPlanMode` (`PreToolUse`), refusing once on `FAIL` (`>= 0.70`) and advising on `WARN`. |
| `priority_review` | `false` | — | None (Antigravity subagents) | Enables `review_prepare` and `review_submit` for `/prio-review` sharded P0–P3 diff reviews via read-only `reviewer` subagents. |
| `stream_rules` | `false` | — | None | Loads Markdown rules from `rules_dirs` and matches RE2 `condition` patterns against tool calls (`PreToolUse`/`PostToolUse`) and planner prose/thinking (`PostInvocation`). |
| `judged_rules` | `false` | — | Judge (`judge_backend`) | Evaluates rule files with `question` frontmatter against the judge on `PostToolUse` and `PostInvocation`, queuing warnings when `noul >= judged_rules_threshold`. |
| `omfg` | `false` | — | None | Enables `omfg_validate` and `omfg_save` for `/omfg` to validate and write permanent Markdown rules into `omfg_rule_dir`. |
| `model_tuning` | `false` | — | None | Injects model-tier prompt guidance at `SessionStart` when `modelName` matches a known Claude, GPT, or Gemini family. |
| `decision_memory` | `false` | — | Provider (`decision_memory_route`) | Extracts quoted project decisions on `Stop`, consolidates via `worker.mjs`, injects `## Project decisions` at `SessionStart`, and enables `decisions_list` / `decisions_delete`. |
| `turn_watchdog` | `false` | — | Provider (`turn_watchdog_route`) | Reviews transcripts every `turn_watchdog_interval` turns via `worker.mjs`, using `AGENTS.md` guidance and queuing `blocker`/`concern`/`nit` notes (halts after 3 consecutive failures). |
| `ask_model` | `false` | — | Provider (`ask_model_default_route` or `route`) | Enables the `ask_model` MCP tool to send self-contained prompts to configured Anthropic-Messages-compatible routes. |
| `loop_guard` | `false` | — | None | Denies an identical tool call (ignoring summary/description labels) after `loop_guard_limit` consecutive repetitions without a different succeeding call. |
| `diagrams` | `false` | — | None | Injects D2/`nomnoml` steering at `SessionStart`, blocks or steers Mermaid file writes and `.mmd`/`.mermaid` files outside `diagrams_mermaid_exempt_paths`, and requests redraws on unquoted Mermaid prose once per prompt. |
| `diagram_check` | `false` | `diagrams=true` | None (local `d2` / vendored `nomnoml`) | Enables `check_diagram` MCP tool; when `diagram_check_written_files=true`, also validates `.d2` and `.nomnoml` writes in `PreToolUse`. |

### All 52 Configuration Keys

Invalid values never crash hooks or tools: `parse()` (`src/core/config.ts`) falls back to the default and records an issue reported by `modpack_status` / `node ./dist/cli.mjs status`.

| Key | Type | Default | Constraints / Options |
|---|---|---|---|
| `stop_gate` | `boolean` | `false` | `true` \| `false` |
| `judge_backend` | `string` | `"typesafe"` | `typesafe`, `openrouter` |
| `judge_model` | `string` | `"jev-1.14.0"` | Model id (`/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/`) |
| `judge_base_url` | `string` | `""` | Empty or bare `https://host` origin (no path, query, fragment, userinfo, or custom port) |
| `judge_key_variable` | `string` | `""` | Empty or env var name (`/^[A-Za-z_][A-Za-z0-9_]{0,127}$/`) |
| `key_variables` | `string` | `""` | Comma/space-separated subset of the 6 `KEY_VARIABLES` names |
| `edit_scorecard` | `boolean` | `false` | `true` \| `false` |
| `edit_scorecard_cadence` | `string` | `"each-edit"` | `each-edit`, `turn-end` |
| `plan_scorecard` | `boolean` | `false` | `true` \| `false` |
| `priority_review` | `boolean` | `false` | `true` \| `false` |
| `priority_review_min_priority` | `string` | `"P3"` | `P0`, `P1`, `P2`, `P3` |
| `priority_review_max_reviewers` | `number` | `16` | Whole number `1..16` |
| `priority_review_reviewer_model` | `string` | `"inherit"` | `inherit`, `flash_lite`, `flash`, `pro` |
| `stream_rules` | `boolean` | `false` | `true` \| `false` |
| `stream_rules_interrupt_mode` | `string` | `"tool-only"` | `tool-only`, `never` |
| `stream_rules_repeat_mode` | `string` | `"once"` | `once`, `after-gap` |
| `stream_rules_repeat_gap` | `number` | `10` | Whole number `1..1000` |
| `rules_dirs` | `string` | `".agents/rules, ~/.agents/rules"` | Up to 32 comma-separated POSIX paths (relative, `~/...`, or `/...`) |
| `judged_rules` | `boolean` | `false` | `true` \| `false` |
| `judged_rules_threshold` | `number` | `0.7` | Number `> 0` and `<= 1` |
| `omfg` | `boolean` | `false` | `true` \| `false` |
| `omfg_rule_dir` | `string` | `".agents/rules"` | Non-empty POSIX path (relative, `~/...`, or `/...`) |
| `model_tuning` | `boolean` | `false` | `true` \| `false` |
| `model_tuning_weight` | `string` | `"auto"` | `auto`, `light`, `medium`, `heavy` |
| `decision_memory` | `boolean` | `false` | `true` \| `false` |
| `decision_memory_route` | `string` | `"openrouter"` | `minimax`, `moonshot`, `zai`, `deepseek`, `openrouter` |
| `decision_memory_min_prompt_length` | `number` | `16` | Whole number `1..10000` |
| `decision_memory_consolidate_minutes` | `number` | `5` | Whole number `1..1440` |
| `decision_memory_injection_token_limit` | `number` | `15000` | Whole number `100..50000` |
| `routes_minimax_model` | `string` | `""` | Empty (catalog default `MiniMax-M4`) or model id |
| `routes_moonshot_model` | `string` | `""` | Empty (catalog default `kimi-k3.1-pro`) or model id |
| `routes_zai_model` | `string` | `""` | Empty (catalog default `glm-5.4`) or model id |
| `routes_deepseek_model` | `string` | `""` | Empty (catalog default `deepseek-v4-pro`) or model id |
| `routes_openrouter_model` | `string` | `""` | Empty (catalog default `openai/gpt-5.6-terra`) or model id |
| `turn_watchdog` | `boolean` | `false` | `true` \| `false` |
| `turn_watchdog_interval` | `number` | `1` | Whole number `1..100` |
| `turn_watchdog_route` | `string` | `"openrouter"` | `minimax`, `moonshot`, `zai`, `deepseek`, `openrouter` |
| `turn_watchdog_min_severity` | `string` | `"concern"` | `nit`, `concern`, `blocker` |
| `turn_watchdog_max_notes` | `number` | `4` | Whole number `1..32` |
| `turn_watchdog_immune_turns` | `number` | `3` | Whole number `0..100` |
| `ask_model` | `boolean` | `false` | `true` \| `false` |
| `ask_model_default_route` | `string` | `"openrouter"` | `minimax`, `moonshot`, `zai`, `deepseek`, `openrouter` |
| `loop_guard` | `boolean` | `false` | `true` \| `false` |
| `loop_guard_limit` | `number` | `4` | Whole number `1..100` |
| `diagrams` | `boolean` | `false` | `true` \| `false` |
| `diagrams_default_engine` | `string` | `"d2"` | `d2`, `nomnoml` |
| `diagrams_d2_layout` | `string` | `"dagre"` | `dagre`, `elk` |
| `diagrams_d2_theme` | `number` | `0` | Whole number `0..999` |
| `diagrams_mermaid_policy` | `string` | `"block"` | `block`, `steer` |
| `diagrams_mermaid_exempt_paths` | `string` | `""` | Up to 32 comma-separated `~/...` or `/...` paths |
| `diagram_check` | `boolean` | `false` | `true` \| `false` (requires `diagrams=true`) |
| `diagram_check_written_files` | `boolean` | `false` | `true` \| `false` |

## Keys & Security

Plaintext API keys are **never** stored in `config.json`. `refusal()` and `saveConfigValue()` reject all 6 secret key identifiers with guidance to export the environment variable and allowlist it in `key_variables`:

| Secret key identifier | Environment variable | Used by |
|---|---|---|
| `typesafe_key` | `TYPESAFE_API_KEY` | Judge (`typesafe`) |
| `openrouter_key` | `OPENROUTER_API_KEY` | Judge (`openrouter`) & `openrouter` route |
| `minimax_key` | `MINIMAX_API_KEY` | `minimax` route |
| `moonshot_key` | `MOONSHOT_API_KEY` | `moonshot` route |
| `zai_key` | `ZAI_API_KEY` | `zai` route |
| `deepseek_key` | `DEEPSEEK_API_KEY` | `deepseek` route |

- **`key_variables` allowlist**: `EnvKeys` (`src/core/key-variable.ts`) reads **only** environment variables explicitly listed in `key_variables` (e.g. `OPENROUTER_API_KEY, TYPESAFE_API_KEY`) or named in `judge_key_variable`. Unapproved `process.env` secrets are never read.
- **Outbound redaction (`src/core/outbound.ts`)**: Every prompt, subject, question, and error string sent to or quoted from a judge or provider route passes `Outbound.redact()`, which replaces approved keys (longest-first) and 6 known token formats (`PRIVATE_KEY`, `BEARER_TOKEN`, `ANTHROPIC_KEY`, `API_KEY`, `GITHUB_TOKEN`, `AWS_ACCESS_KEY`) with `⟦SECRET:<LABEL>:REDACTED⟧`.
- **Transport hygiene**: Requests send `User-Agent: agy-modpack/0.1.0` with `redirect: 'manual'`. There is zero usage/quota polling and zero OAuth spoofing.

## CLI Commands

Run with Node 24 against the built CLI bundle (`node ./dist/cli.mjs`):

- `node ./dist/cli.mjs status` — show feature switches, key approvals, active routes, receipts, and config issues (never prints secret values).
- `node ./dist/cli.mjs config get [key]` — print one config option (with metadata) or all 52 options.
- `node ./dist/cli.mjs config set <key> <value>` — validate and persist a setting (refuses `SECRET_KEYS` and unsatisfied dependencies like `diagram_check` without `diagrams`).
- `node ./dist/cli.mjs config reset [key]` — reset one option or all options back to defaults (all features off).
- `node ./dist/cli.mjs probe [--confirm]` — send one live connection check to each active judge and provider route; without `--confirm`, refuses and makes zero HTTP calls so live paid requests require explicit confirmation.

## MCP Tools

The stdio MCP server (`dist/mcp.mjs`, declared in `mcp_config.json`) exposes 11 tools total:

### Always available (3)

- `modpack_status`: show feature standing, key variable approvals, route readiness, receipts, and config issues.
- `modpack_config`: read, update, or reset persistent options (`action`: `get` | `set` | `reset`); emits `notifications/tools/list_changed` whenever configuration mutates.
- `modpack_probe`: send one live connection check per active judge/provider route (requires `confirm: true`).

### Feature-gated (8)

- `ask_model` (requires `ask_model`): query a configured external model route (`prompt`, optional `route`).
- `check_diagram` (requires `diagram_check`, which requires `diagrams`): validate D2 or `nomnoml` source (`engine`, `source`) and report diagnostics, counts, and D2 text-drawing column width.
- `review_prepare` (requires `priority_review`): shard repository changes (`base` ref or working tree vs `HEAD`) into disjoint file shares for parallel reviewers.
- `review_submit` (requires `priority_review`): submit a reviewer share (`runId`, `shareIndex`, findings `P0`–`P3`); returns the merged report once all shares arrive.
- `omfg_validate` (requires `omfg`): validate a JSON rule draft against RE2 regex compilation and frontmatter limits.
- `omfg_save` (requires `omfg`): write a validated Markdown rule file into `omfg_rule_dir`.
- `decisions_list` (requires `decision_memory`): list stored workspace decisions (`Architecture`, `Product`, `Style`) with 6-hex ids and consolidation queue status.
- `decisions_delete` (requires `decision_memory`): delete one stored decision by its 6-hex id.

## Skills & Agents

- **4 skills (`skills/*/SKILL.md`)**:
  - `modpack` (`/modpack`, `skills/modpack/SKILL.md`): inspect status, update configuration safely, and run confirmed probes.
  - `prio-review` (`/prio-review`, `skills/prio-review/SKILL.md`): run sharded P0–P3 parallel code reviews using `review_prepare`, `reviewer` subagents, and `review_submit`.
  - `omfg` (`/omfg`, `skills/omfg/SKILL.md`): draft, validate (`omfg_validate`), and persist (`omfg_save`) permanent rules in `omfg_rule_dir`.
  - `decisions` (`/decisions`, `skills/decisions/SKILL.md`): inspect (`decisions_list`) or delete (`decisions_delete`) persisted project decisions.
- **2 agents (`agents/*.md`)**:
  - `reviewer` (`agents/reviewer.md`): read-only single-share diff reviewer reporting evidence-backed P0–P3 findings via `review_submit`.
  - `watchdog` (`agents/watchdog.md`): read-only transcript auditor checking recent turns for broken constraints, unverified claims, or circling.

## Not ported

The following `claude-code-modpack` features and behaviors are intentionally not ported or have platform differences in Antigravity:

- `subagent_routing`: Antigravity exposes no outbound LLM transport proxy hook for subagents (unlike Claude Code's provider-routing hook). External provider routing for `ask_model`, `decision_memory`, and `turn_watchdog` goes explicitly through `src/core/routes.ts` instead.
- `privacy`: Antigravity has no Claude-Code-style `DISABLE_TELEMETRY` / `DISABLE_ERROR_REPORTING` session environment injection parity. `agy-modpack` enforces privacy at its own outbound boundary via `Outbound.redact()` and default-off feature switches.
- Full `secret_masking` (`$CCMP_` in-conversation / tool-result replacement): Antigravity hooks cannot rewrite arbitrary tool outputs or transcript rows in-place. `agy-modpack` ports the outbound redaction gate (`src/core/outbound.ts`) that redacts approved keys and known token formats (`PRIVATE_KEY`, `BEARER_TOKEN`, `ANTHROPIC_KEY`, `API_KEY`, `GITHUB_TOKEN`, `AWS_ACCESS_KEY`) on every outbound judge/provider call and error string, while leaving in-conversation `$CCMP_` replacement unported.
- `astCondition` in rule frontmatter: unsupported (same as `claude-code-modpack`); rules with `astCondition` only are skipped, while rules with both `astCondition` and `condition` still enforce `condition` with a note.
- `d2` binary: not bundled in `vendor/` (MPL-2.0); install `d2` separately on `PATH` when using D2 checks/renders.

## Development & Verification

Run the offline end-to-end verification gate:

```sh
./scripts/verify.sh
```

`scripts/verify.sh` verifies `vendor/SHA256SUMS` and vendor file-set parity, builds `dist/{hook,worker,mcp,cli}.mjs`, runs `agy plugin validate --strict`, checks internal consistency via `bun run scripts/drift.ts`, runs strict `tsc --noEmit`, runs `bun test` in an isolated temp `HOME` and `AGY_MODPACK_DATA_DIR`, and scans `src/`, `scripts/`, and `tests/` for refused constructs (`any`, `!`, `as unknown as`).

Licensed under the Apache License, Version 2.0 (`LICENSE`, `NOTICE`).
