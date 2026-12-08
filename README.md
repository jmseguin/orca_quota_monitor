# Orca Quota Monitor (`quota-monitor`)

Self-sufficient Orca sidebar plugin that monitors AI model quotas, tracks empirical burn rates (`%/hr`) and runway (`Est. empty in`), and provides configurable `Off | Advise | Auto` guardrail hooks.

> **Provider Support:** The current release focuses on **Antigravity (`agy`)**. Additional providers are on the roadmap, with **Claude Code** next.

## Features

- **Dual-Ring SVG Gauges:** Weekly (outer ring) and 5-Hour (inner ring) remaining %, with the lower limiting % centered.
- **Status & Thresholds:** `Normal` (`> 20%`), `Warning` (`5%–20%`), and `Danger` (`≤ 5%` reserve), customizable in Orca Settings.
- **Hook Policy (`Default | Off | Advise | Auto`):**
  - **Default:** Inherits global Orca Settings (`Off` by default).
  - **Off / Advise / Auto:** Sets a per-project `.agents/quota-policy.json` override (`Advise` logs & injects `[Quota Context]`; `Auto` steps down `--model` in `Warning` and pauses automated `agy` launches/prompts at `Danger` `≤ 5%` until reset).
- **Observed Burn-Rate Tiers:** Tracks `%/hr` per model in `orca.storage` and mirrors calibrated tiers to `~/.cache/antigravity-quota-monitor/burn-stats.json`.

## Commands & Settings

- **Command Palette:** `Quota Monitor: Toggle Hook Policy` (`quota.togglePolicy`)
- **Settings:** `enforcementMode` (`off` | `advise` | `auto`), `warningThresholdPct` (default `20`), `dangerThresholdPct` (default `5`)

## Development & Tests

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
