---
name: walk-forward
description: Test a strategy in rolling time windows to assess robustness over time. Use when the user wants to know if results are stable across different market regimes.
---

# Walk-Forward Robustness

Rolling-window backtest to expose regime dependence. Single-period results lie; this is the antidote.

## Step 1: Pick windows

Default: 4 windows of 90 days each, contiguous, ending today.

```
windows = [
  { from: today-360, to: today-270 },
  { from: today-270, to: today-180 },
  { from: today-180, to: today- 90 },
  { from: today- 90, to: today      },
]
```

Override on user input:
- "weekly" → 12 windows × 30 days
- "yearly regimes" → 4 windows × 365 days
- Explicit list of `{from, to}` pairs → use as-is.

For higher timeframes (D, W) extend window size so each holds at least ~30 trades.

## Step 2: Run

```
strategy_walk_forward_ws({
  source,
  symbol,
  timeframe,
  windows,
  inputs?: { ... }
})
```

WS path only — CDP path doesn't have a clean walk-forward primitive yet.

## Step 3: Per-window report

```
## Walk-Forward: [Strategy] on [Symbol] [TF]

| Window | From | To | Net % | Win % | PF | Max DD % | Trades |
|--------|------|----|-------|-------|----|----------|--------|
| 1      | ...  |... | ...   | ...   |... | ...      | ...    |
...

### Aggregate
- Net % mean ± std: X ± Y
- Win % mean ± std: X ± Y
- Max DD worst: Z
- Negative windows: K / N
```

## Step 4: Verdict

Classify the result:

- **Robust** — all (or N-1) windows positive, std/mean < 0.5. Strategy generalizes.
- **Regime-dependent** — 1-2 negative windows, big variance. Works in some markets, fails in others. Flag which regimes (trending vs choppy if known).
- **Fragile** — majority of windows flat or negative. In-sample success was probably overfit. Reject or rework.

## Step 5: Recommendations

- Robust → safe to forward-test or paper-trade.
- Regime-dependent → add a regime filter (trend vs range, vol bucket) and re-test.
- Fragile → return to `param-sweep` with a wider grid OR fundamental redesign.
- Always show the worst window's exit breakdown (`by_exit_type`) — reveals failure mode (e.g., all `FULL_SL` in window 2 = SL too tight for that regime).
