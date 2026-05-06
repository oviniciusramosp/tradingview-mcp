# Backtest playbook — TradingView Desktop via CDP

Consolidated learnings from running real backtests against TradingView Desktop 3.x.
Read this before touching any strategy_tester code or before running a sweep.

## TL;DR — the 5 things you must internalize

1. **The Strategy Tester PANEL TEXT is the source of truth.** Not `_reportData`. Use `_scrapePanelMetrics()`.
2. **Don't scroll the chart to "load bars".** It's unnecessary — the panel already has the right numbers.
3. **Strategy detection is by `reportData/ordersData/performance` presence** — not by `is_price_study === false`.
4. **`s.id` in `dataSources()` is a function** — call it.
5. **The "Update report" banner is silent.** Every mutation tool here auto-clicks it. If you see stale data, investigate `ensureReportFresh`.

The rest of this doc explains why and shows the patterns.

---

## Why the panel text beats `_reportData`

TradingView's chart engine loads bars lazily. On a 5-minute timeframe with 365d range, the chart only has the last ~70 days of bars in memory until you scroll back. `_reportData.value()` is the engine's internal computation over those loaded bars — so it returns 22 trades when the actual full-range result is 194.

But the **Strategy Tester panel** (`[class*="strategyReport"]`) shows the metrics computed over the *configured* backtest range, regardless of which bars are visible on the chart. That's the user-visible truth and what we should report.

### How to read the panel text

```js
var panel = document.querySelector('[data-name="backtesting"]')
  || document.querySelector('[class*="strategyReport"]')
  || document.querySelector('[class*="layout__area--bottom"]');
var text = panel.innerText;
// Layout (TV 3.x):
//   Strategy Report
//   <Strategy Name>
//   <Date Range>            e.g. "May 6, 2025 — May 6, 2026"
//   Metrics | List of trades | More
//   Total P&L
//   <value>                 e.g. "+434.25"
//   <currency>              e.g. "USDT"
//   <pct>                   e.g. "+4.34%"
//   Max equity drawdown
//   ...
//   Total trades
//   194
//   Profitable trades
//   45.88%
//   89/194
//   Profit factor
//   1.077
```

Implementation in `src/core/strategy_tester.js#_scrapePanelMetrics()`. It splits by newline, finds each label, takes the next 4 lines as the value cluster, and parses currency/pct/number from there.

### Merge order in `getSummary`

```
canonical = _normalizeMetrics(reportData.performance + reportData.performance.all)
panel = _scrapePanelMetrics()
if (panel) {
  // Panel beats engine for: total_trades, win_rate_pct, profit_factor,
  // net_profit, net_profit_pct, max_drawdown_abs, max_drawdown_pct
  canonical = { ...canonical, ...panel.canonical }
}
```

Engine values still feed `sharpe`, `sortino`, `avg_*`, sub-bucket per-side metrics — those don't appear in the visible panel and the engine values for those don't go stale the same way (they're proportional, not count-based).

---

## Strategy detection — the two bugs in upstream

### Bug A: `is_price_study === false` skips overlay strategies

`strategy(overlay=true)` strategies have `metaInfo().is_price_study === true` because they render on the price pane. Filtering by `is_price_study === false` excludes them.

**Wrong:**
```js
if (s.metaInfo().is_price_study !== false) continue;
```

**Right:**
```js
if (!s.reportData && !s.ordersData && !s.performance) continue;
```

Any DataSource exposing one of these three is a strategy DataSource. This works for both overlay and non-overlay strategies.

### Bug B: `s.id` is a function

In `chart.getAllStudies()` the entries have `.id` as a string property. But the entries returned by `chart.model().model().dataSources()` have `.id` as a function. They look interchangeable but they're not.

**Wrong:**
```js
if (s.id === study_id) { ... }       // always false
chart.getStudyById(s.id);             // passes function as id
```

**Right:**
```js
var sId = (typeof s.id === 'function') ? s.id() : s.id;
if (sId === study_id) { ... }
chart.getStudyById(sId);
```

---

## `reportData` shape (TV 3.x)

```
reportData = {
  currency: "USDT",
  settings: {
    dateRange: {
      backtest: { from: <ms>, to: <ms> },   // configured range
      trade:    { from: <ms>, to: <ms> },   // first trade to last trade
    }
  },
  buyHold: [...],
  buyHoldPercent: [...],
  filledOrders: [...],   // every order including partials
  trades: [...],          // grouped trades; each has e (entry), x (exit), q (qty), tp, cp, rn, dd
  firstTradeIndex: 0,
  performance: {
    // top-level — strategy-wide ratios
    sharpeRatio: -0.36,
    sortinoRatio: -0.36,
    maxStrategyDrawDown: 754.47,
    maxStrategyDrawDownPercent: 0.0754,
    maxStrategyRunUp: 188.88,
    maxStrategyRunUpPercent: 0.019,
    buyHoldReturn: 1430.35,
    buyHoldReturnPercent: 0.143,
    buyHoldGainPercent: 0.143,
    openPL: 0,
    openPLPercent: 0,
    avgMarginUsed: 937.5,
    maxMarginUsed: 2574.9,

    all:   { /* per-side bucket: see below */ },
    long:  { /* same shape as .all */ },
    short: { /* same shape as .all */ },
  },
}

performance.all (and .long, .short) = {
  netProfit: -680.73,
  netProfitPercent: -0.068,           // decimal, NOT %
  profitFactor: 0.169,
  percentProfitable: 0.227,           // decimal, NOT %
  totalTrades: 22,
  numberOfWiningTrades: 5,
  numberOfLosingTrades: 17,
  totalOpenTrades: 0,
  avgTrade: -30.94,
  avgWinTrade: 27.75,
  avgLosTrade: 48.20,
  avgTradePercent: -0.010,            // decimal
  avgWinTradePercent: 0.024,
  avgLosTradePercent: 0.020,
  largestWinTrade: 50.10,
  largestLosTrade: 64.45,
  largestWinTradePercent: 0.042,
  largestLosTradePercent: 0.026,
  grossProfit: 138.78,
  grossProfitPercent: 0.014,
  grossProfitWC: 143.42,              // without commission
  grossLoss: 819.51,
  grossLossPercent: 0.082,
  grossLossWC: 787.40,
  commissionPaid: 36.75,
  ratioAvgWinAvgLoss: 0.576,
  avgBarsInTrade: 564,
  avgBarsInWinTrade: 614,
  avgBarsInLossTrade: 549,
  marginCalls: 0,
  maxContractsHeld: 15605.49,
}
```

Percentages here are decimals (`0.227` for 22.7%). The panel scrape returns decimals too — our canonical schema stores decimals everywhere. Multiply by 100 only when formatting for humans.

---

## Trade list shape (`reportData.trades[i]` and `ordersData()[i]`)

```
{
  e: { c, p, tm, tp },    // entry: c=comment text, p=price, tm=time_ms, tp="se" (short entry) | "le"
  x: { c, p, tm, tp },    // exit: same shape, tp="sx" | "lx"
  q: 13947.93,             // quantity
  tp: { v, p },            // trade profit: v=USD, p=pct (decimal)
  cp: { v, p },            // cumulative profit
  rn: { v, p },            // run-up
  dd: { v, p },            // drawdown
}
```

### Categorizing exits by signal text

The `e.c` and `x.c` strings carry strategy-specific signal info:
```
"Custom | Short Exit | Full SL @ +2% | -1R ($-47.37)"
"Custom | Short Exit | TP1 @ -4% | +1R ($+46.36) | Closed 50%"
"Custom | Short Exit | BE after TP1 @ -0.1% | +1.03R ($+47.52) | Closed"
"Custom | Short Exit | TP2 @ -10% | +2.5R ($+118.42)"
```

`classifyExitType` in `src/core/data.js` matches these to the canonical exit types:
- `FULL_SL` — stop-loss exit
- `TP1`, `TP2`, `TP3`, `TP1_PARTIAL` — take-profit
- `BE_AFTER_TP1` — moved to break-even after TP1 hit
- `BE` — generic break-even
- `TRAILING` — trailing stop
- `OTHER` — unrecognized

Be aware: each entry can pair with multiple exits (TP1 partial closes 50%, then TP2 or BE closes the rest). "Total exits" ≠ "unique entries". Use entry timestamp grouping if you need entry counts.

---

## Strategy Tester date-range picker

The Tester has its OWN date range selector, independent of the chart's visible range. Button text matches `/\w+ \d+, \d{4} *[—-] *\w+ \d+, \d{4}/`.

Click flow:
1. Find the date button in `[class*="layout__area--bottom"]` matching that regex
2. Click it
3. The menu opens in a portal — find the menu item with smallest visible bounding rect matching the preset label ("Last 7 days", "Last 30 days", "Last 90 days", "Last 365 days", "Year to date", "Entire history", "From the visible range", "Custom date range…")
4. Click via CDP `Input.dispatchMouseEvent` at the rect center (NOT `element.click()` — portals don't react reliably)

Custom range: same flow but click "Custom date range…", then fill the two date inputs, click Apply.

If the preset is already selected, the click is a no-op — but we explicitly re-click anyway, then trigger `ensureReportFresh()` to detect any banner that appeared.

---

## "Update report" banner (silent staleness)

After mutating inputs, symbol, timeframe, or visible range, the panel may show a banner:
> The report is outdated. Update report

If you don't click it, the panel keeps showing the OLD numbers. There is no programmatic flag for this — only the DOM presence of a button with text `"Update report"`.

`ensureReportFresh({ timeoutMs })` in `src/core/freshness.js`:
1. Detects the banner button
2. Clicks it if present
3. Polls a "metric fingerprint" of the panel until 3 consecutive identical reads (or timeout)
4. Returns `{ recalculated, took_ms, stable, samples }`

Hooks: every mutation tool here calls it automatically. If you write a new mutation tool, call it at the end.

---

## Multi-strategy charts

If a chart has multiple strategies attached, the Strategy Tester only displays one. There's no "select active strategy" API in the public TV interface.

Workaround: hide all OTHER strategies. The tester then auto-focuses on the only visible one.

```js
strategy_tester_set_active({ study_id })
// → for each is_strategy source: setVisible(s.id() === study_id)
```

After hiding/unhiding, run `ensureReportFresh()` because the focused strategy's report may be cached.

---

## Common token traps

### Trap: pulling 500 OHLCV bars to "see" recent action
Don't. Use `data_get_ohlcv({ summary: true })` or `quote_get` or `data_get_study_values`.

### Trap: looping `chart.getStudyById(id).getInputValues()` across 50 sweep parameters
Don't. Use `strategy_tester_sweep` or `strategy_param_sweep_ws` — they keep the loop in JS/Node, return only the ranking.

### Trap: re-reading the chart state after every step
Cache it. `chart_get_state` once at session start; the entity IDs are stable for the session.

### Trap: scrolling the chart back to "force load" before reading metrics
Unnecessary. The panel scrape is already showing the full configured range.

### Trap: parsing TradingView's localized labels
Don't. Use the canonical schema (`net_profit_pct`, `profit_factor`, `win_rate_pct`, etc.). The mapping is in `_normalizeMetrics()` and `_scrapePanelMetrics()`.

---

## End-to-end checklist for "run a backtest"

```
1.  tv status                       → confirm CDP up
2.  tv state                        → get current symbol, tf, study IDs
                                       (cache the strategy entity_id)
3.  ui_open_panel strategy-tester open
4.  strategy_tester_set_active({ study_id })
                                    → focus the strategy
5.  strategy_tester_set_backtest_range({ preset: "365d" })
6.  strategy_tester_get_summary({ entity_id: <id> })
                                    → returns canonical schema + breakdown
                                       (uses panel scrape, no chart scroll)
```

For sweeps:
```
strategy_tester_sweep({ symbols, param_grid, study_id })
```

For server-side backtest WITHOUT chart (fastest, but speculative WS — verify against live capture before trusting):
```
strategy_backtest_ws({ source, symbol, timeframe, from, to, inputs, properties })
```
