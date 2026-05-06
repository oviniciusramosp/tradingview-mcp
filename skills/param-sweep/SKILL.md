---
name: param-sweep
description: Sweep a parameter grid over a Pine strategy and rank results. Use when the user wants to optimize inputs (e.g., "find the best SMA length", "test TP1 alloc 20..90 step 5").
---

# Parameter Sweep

Grid search over strategy inputs. Rank by `net_profit_pct`, anchor with worst cases, hand off to `walk-forward` for robustness.

## Step 1: Establish source + grid

- Source: Pine file/text OR a `study_id` attached to the chart.
- Grid: explicit map of input → list of values. If unclear, ask:
  > "Which params? What ranges? E.g. `TP1 Allocation %`: 20..90 step 10."
- If user gives input names but not IDs, call `strategy_tester_get_inputs({ entity_id })` to map labels to ids and validate `min`/`max`/`type`.

Convert ranges to explicit lists: `20..90 step 10` → `[20, 30, 40, 50, 60, 70, 80, 90]`.

## Step 2: WS path (preferred)

```
strategy_param_sweep_ws({
  source,
  symbol,
  timeframe,
  baseInputs?: { ... },
  grid: { "in_4": [20, 30, 50, 70, 90], "in_7": [1.5, 2.0, 2.5] }
})
```

Parallel execution, no chart involvement. Use input ids (`in_N`) for the grid keys.

## Step 3: CDP path (chart-attached)

```
strategy_tester_sweep({
  study_id,
  symbols?: [...],
  timeframes?: [...],
  param_grid: { "TP1 Allocation %": [20, 50, 90], "Risk:Reward": [1.5, 2.0] }
})
```

Labels OR ids both accepted. Replaces the broken `batch_run` for strategies.

## Step 4: Report

Cardinality first: report `combinations = product(len(values))`. If > 200, warn the user before running.

```
## Sweep: [Strategy] on [Symbol] [TF]
**Grid:** [params + sizes] — N combos

### Top 5 by net_profit_pct
| # | Params | Net % | PF | Win % | Max DD % | Trades |
|---|--------|-------|----|-------|----------|--------|
| 1 | ...    | ...   |... | ...   | ...      | ...    |

### Worst 3 (anchor)
| # | Params | Net % | PF | Max DD % |

### Observation
- [param X dominates / has flat region / cliff at value Y]
- [warn if best result has < 30 trades — likely overfit]

### Next step
- "Run `walk-forward` on top-3 to confirm robustness."
```

## Step 5: Cautions

- A single-best params row in-sample = overfitting. Always recommend `walk-forward` next.
- If top-5 cluster in a narrow neighborhood, the optimum is robust. If they're scattered, the surface is noisy.
- Drop rows with < 20 trades from ranking — too few samples.
