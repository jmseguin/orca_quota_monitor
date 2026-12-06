# Antigravity Quota Monitor (Orca Plugin)

Self-sufficient Orca sidebar plugin that monitors Antigravity model quotas (`agy usage --json` and `agy models`), tracks empirical burn rates (`%/hr`) and runway (`Est. empty in`), and provides configurable `Advise` / `Auto` guardrail hooks.

## Features

- **Dual-Ring SVG Gauges:** Weekly (outer ring) and 5-Hour (inner ring) remaining %, with the lower limiting % centered.
- **Status & Thresholds:** `Normal` (`> 20%`), `Warning` (`5%–20%`), and `Danger` (`≤ 5%` reserve), customizable in Orca Settings.
- **Hook Policy (`Advise | Auto`):**
  - **Advise (default):** Logs advisories and injects `[Quota Context]` with recommended `low` / `medium` / `high` burn-rate models into `agy` launch/orchestration prompts.
  - **Auto:** Steps down `--model` by one burn tier when in `Warning` or when `Est. empty < Reset`, and pauses automated `agy` launches/prompts at `Danger` (`≤ 5%`) until the quota resets.
- **Observed Burn-Rate Tiers:** Tracks `%/hr` per model in `orca.storage` and mirrors calibrated tiers to `~/.cache/antigravity-quota-monitor/burn-stats.json`.

## Commands & Settings

- **Command Palette:** `Antigravity Quota: Toggle Advise / Auto Policy` (`quota.togglePolicy`)
- **Settings:** `enforcementMode` (`advise` | `auto`), `warningThresholdPct` (default `20`), `dangerThresholdPct` (default `5`)

## Development & Tests

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
