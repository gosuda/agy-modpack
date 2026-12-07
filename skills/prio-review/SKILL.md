---
name: prio-review
description: Run a sharded P0-P3 parallel code review over repository changes against HEAD or a git base ref using review_prepare, reviewer subagents, and review_submit. Use when the user asks for /prio-review or prioritized bug-focused diff review.
---

# Priority Code Review (`/prio-review`)

Runs parallel read-only reviewer subagents (`agents/reviewer.md`) across disjoint file shards and aggregates P0–P3 findings into one verified report.

## Prerequisites
- `priority_review` must be enabled (`modpack_config` `{"action": "set", "key": "priority_review", "value": true}`).

## Workflow

1. **Prepare shares**: Call MCP tool `review_prepare` with optional `base` (e.g. `main`, `HEAD~3`, or omitted to review working tree against `HEAD`).
   - If the response says nothing is reviewable (e.g., all changed files are lockfiles/generated), report that and stop.
   - Otherwise inspect the returned JSON: `runId`, `reviewerModel`, `shareCount`, and `shares[]` (`{ shareIndex, files, prompt }`).

2. **Dispatch parallel reviewer subagents**:
   - For each share in `shares[]`, invoke one read-only subagent using the `reviewer` agent instructions (pass `shares[i].prompt` verbatim along with the `agents/reviewer.md` rules, and `Model: reviewerModel`).
   - Wait for all shares to call `review_submit`.

3. **Present the aggregated report**:
   - The final `review_submit` call returns the merged report (`Verdict`, `Findings` P0–P3 counts, numbered anchors `<file>:<start>-<end>`, `Reviewers` per-share status, excluded/untracked notes).
   - Summarize the top P0/P1/P2 findings clearly without re-litigating false positives already filtered out.
