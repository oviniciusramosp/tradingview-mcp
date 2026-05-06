---
name: backtest-strategy
description: Run a complete Pine Script strategy backtest with metrics, trade breakdown, and recommendations. Use when the user wants to test a single strategy on a single symbol/timeframe.
---

# Backtest Strategy

End-to-end backtest of one Pine strategy on one symbol/timeframe. Pick the fastest path for the data you have.

## Step 1: Decide path

- Source code available (file or pasted Pine) → **WS path** (Step 2). No chart needed, faster, fresher.
- Strategy already attached to chart (user is iterating live) → **CDP path** (Step 3).
- Unsure? Call `chart_get_state` once. If a strategy entity exists and matches the user's intent, use CDP. Otherwise ask for source.

## Step 2: WS path (preferred)

1. `pine_check({ source })` — fail fast on compile errors. If errors, surface them and stop.
2. `strategy_backtest_ws({ source, symbol, timeframe, from, to, inputs?, properties? })` — single call returns metrics + trades + equity.
3. Skip to Step 4.

Defaults: `from`/`to` = last 365 days. If user gives a preset like "30d" or "ytd", convert to dates client-side.

## Step 3: CDP path

1. `chart_get_state` — find the strategy `entity_id` (study_id).
2. If multi-strategy chart: `strategy_tester_set_active({ study_id })`.
3. `strategy_tester_configure({ study_id, timeframe, range: "365d" })` — one shot: focus, TF, date range, auto-recalc.
4. `strategy_tester_get_summary({ entity_id: study_id, include_trades: true })` — canonical metrics + trades + breakdown.
5. If user wants raw trades: `strategy_tester_export_trades({ entity_id, format: "json" })`.

The stale-report banner is auto-handled by `strategy_tester_*`. Don't click it manually.

## Step 4: Report

Use the canonical schema from `strategy_tester_get_summary` directly. Do NOT re-parse TV's localized keys.

```
## Backtest: [Strategy] on [Symbol] [TF]
**Range:** [from] → [to]

### Metrics
| Metric | Value |
|--------|-------|
| Net Profit % | ... |
| Profit Factor | ... |
| Win Rate % | ... |
| Max Drawdown % | ... |
| Total Trades | ... |
| Sharpe | ... |

### Exit Breakdown
- FULL_SL: N
- TP1_PARTIAL: N
- TP2: N
- BE_AFTER_TP1: N
- (others as present)

### Top 3 Wins / Top 3 Losses
[from trades]

### Recommendations
[follow strategy-report skill conventions]
```

## Step 5: Suggestions

- Profit factor < 1.2 → fundamental rework needed.
- Win rate < 50% but PF > 1.5 → working but tighten entries to reduce noise.
- Max DD > 20% → position sizing or stop adjustment.
- < 30 trades → loosen entry criteria or extend range before drawing conclusions.
- Heavy `FULL_SL` share vs `TP2` → SL too tight or TP too far.
- For deeper robustness checks, hand off to `walk-forward` skill.
