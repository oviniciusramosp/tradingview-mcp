# TradingView MCP — Claude Instructions

> Personal fork by Vinicius Ramos. Forked from `tradesdontlie/tradingview-mcp` and extended with `strategy_tester.*` namespace, freshness helpers, server-side WS backtest, scanner, authenticated HTTP. Some upstream code paths were broken on TradingView 3.x and are patched here.

## Working agreement (read this first)

These rules apply to every change in this repo. They override default behavior.

1. **Commit per change.** Após cada modificação que faça sentido em si (fix, feature, refactor pequeno) → `git commit`. Não acumule múltiplas mudanças não-relacionadas no mesmo commit. Mensagens em inglês, imperativo, com corpo explicando o **por quê** quando não-óbvio.

2. **Loop de aprendizado contínuo: errar → consertar → consolidar → rodar.** Ao encontrar QUALQUER problema:
   - Conserte de forma definitiva (não workaround). Identifique a causa raiz.
   - Documente no `docs/` (ou nos comentários do código quando o código é o melhor lugar) o que era a expectativa errada e o que é a verdade observada.
   - Atualize/adicione testes que prendem essa lição.
   - Atualize CLAUDE.md / docs onde fizer sentido para a próxima sessão não cair na mesma armadilha.
   - Rode (testes, smoke, runtime) pra confirmar.

3. **Soluções sistemáticas que poupem tokens e rodem rápido.** Sempre que houver uma escolha entre:
   - Múltiplas chamadas MCP narradas pelo agente vs. **uma chamada que retorna estrutura pronta** → escolha a segunda.
   - Loop em JS injetado no browser vs. loop no agente → injete e devolva o resultado já agregado.
   - Pull de dados grandes vs. **summary/canonical schema** → schema canônico.
   - Heurística do agente vs. determinística no código → determinística.
   - DOM scrape com regex frágil vs. **API interna** + fallback DOM → API + fallback.
   - Loop de polling no agente vs. polling com early-exit dentro do tool → tool.

4. **Unit tests onde faz sentido.** Especialmente para:
   - Parsers / normalizadores (ex: canonical metric mapping, exit-type classifier, panel scrape)
   - Pure helpers que rodam offline (ex: `analyze`, `_normalizeMetrics`, `classifyExitType`)
   - Tudo que NÃO precisa de TV runtime para testar.
   - Tools que requerem TV runtime → smoke test manual + nota no PR.
   Ao criar uma função pura, escreva o teste no mesmo commit.

## Backtest workflow — the non-obvious patterns (HARD-LEARNED)

Estas são lições reais de runtime contra TV Desktop 3.x. Ignorar = produzir dados errados silenciosamente.

### 1. NÃO scrollar pra forçar bar load

O Strategy Tester PANEL (`[class*="strategyReport"]` ou `[class*="layout__area--bottom"]`) já mostra as métricas computadas sobre **todo o range configurado**, mesmo que o chart visualmente só tenha carregado os últimos N dias de barras. **Use o painel como source-of-truth** — `_scrapePanelMetrics()` em `src/core/strategy_tester.js` faz isso.

```
panel innerText  →  parsing por label → next-line  →  canonical schema
```

NÃO faça `chart_scroll_to_date` / `chart_set_visible_range` antes do read — é caro e desnecessário.

### 2. `_reportData.value()` é stale (lazy)

A função interna do TV `_reportData` reflete apenas o que o engine processou com base nas barras ATUALMENTE carregadas no chart. Em 5min/365d a engine só tem ~73 dias loaded até você scrollar. Se você ler `_reportData` direto, vai pegar 22 trades quando o real é 194.

→ **Para metrics canônicas** (net_profit, profit_factor, win_rate, total_trades, max_dd): use o painel scrape.  
→ **Para arrays detalhados** (trades individuais, equity curve, dateRange config): use `_reportData` mas saiba que pode estar parcial.

### 3. Strategy detection: NÃO usar `is_price_study === false`

Estratégias com `strategy(overlay=true)` têm `is_price_study === true`. O filtro original do upstream pulava elas. **Use:** `s.reportData || s.ordersData || s.performance`.

```js
for (var i = 0; i < sources.length; i++) {
  var s = sources[i];
  if (!s.metaInfo) continue;
  if (!s.reportData && !s.ordersData && !s.performance) continue;  // ← isso, não is_price_study
  // ...
}
```

### 4. `s.id` em `dataSources()` é função, não property

```js
var sId = (typeof s.id === 'function') ? s.id() : s.id;
```

Comparação direta `s.id === "vBjwz3"` sempre falha (compara function com string).

### 5. `[data-name="backtesting"]` foi removido

Em TV 3.x. Use cascade:
```js
var panel = document.querySelector('[data-name="backtesting"]')
  || document.querySelector('[class*="strategyReport"]')
  || document.querySelector('[class*="layout__area--bottom"]');
```

### 6. Estrutura do `reportData`

```
reportData = {
  currency, settings: { dateRange: { backtest: {from, to}, trade: {...} } },
  buyHold[], buyHoldPercent[],
  filledOrders[], trades[],
  performance: {
    sharpeRatio, sortinoRatio,
    maxStrategyDrawDown, maxStrategyDrawDownPercent,
    maxStrategyRunUp, maxStrategyRunUpPercent,
    buyHoldReturn, buyHoldReturnPercent,
    avgMarginUsed, maxMarginUsed,
    all: {  // ← métricas REAIS de win/loss/totalTrades aqui
      netProfit, netProfitPercent,
      profitFactor, percentProfitable, totalTrades,
      numberOfWiningTrades, numberOfLosingTrades,
      avgTrade, avgWinTrade, avgLosTrade,
      avgTradePercent, avgWinTradePercent, avgLosTradePercent,
      grossProfit, grossLoss, commissionPaid,
      largestWinTrade, largestLosTrade, ...
    },
    long: { ... mesma shape ... },
    short: { ... mesma shape ... }
  }
}
```

`getSummary` flattens performance + performance.all + prefixa long_/short_.

### 7. Banner "Update report" é silencioso

Após mutar inputs, symbol, ou tf, o painel pode mostrar o banner "Update report" enquanto continua exibindo dados antigos. **Toda mutação que afeta strategy** chama `ensureReportFresh()` automaticamente:
- `chart_set_symbol`, `chart_set_timeframe`, `chart_set_visible_range`
- `indicator_set_inputs`, `indicator_toggle_visibility`
- `strategy_tester_*` tools

NÃO precise lembrar — está embutido. Mas se `_reportData` parece stale e o banner não foi clicado, esse é o sinal pra investigar.

### 8. Tester date range é independente do chart range

O Strategy Tester tem seu próprio seletor (botão com texto tipo `"May 6, 2025 — May 6, 2026"`). Mudar o chart visible range NÃO muda o range do tester. Use:
```
strategy_tester_set_backtest_range({ preset: "365d" })
```
ou via menu DOM (presets: 7d, 30d, 90d, 365d, ytd, all, from_chart) ou `{from, to}` ISO.

### 9. Multi-strategy charts: focar UMA estratégia

Se houver múltiplas strategies attached, o tester só mostra uma. Use:
```
strategy_tester_set_active({ study_id })
```
Isso esconde todas as outras (`setVisible(false)`) e deixa apenas a alvo visível.

### 10. Lança TV com CDP no macOS

`tv launch` (que faz pkill + spawn) tem falhas em alguns macOS — o `pkill -f TradingView` às vezes não mata o processo principal. Workaround manual confiável:
```bash
pkill -9 -f 'TradingView.app/Contents'
nohup '/Applications/TradingView.app/Contents/MacOS/TradingView' --remote-debugging-port=9222 >/dev/null 2>&1 &
disown
```
Aguardar até `curl http://localhost:9222/json/version` responder.

---

68 tools for reading and controlling a live TradingView Desktop chart via CDP (port 9222).

## Decision Tree — Which Tool When

### "What's on my chart right now?"
1. `chart_get_state` → symbol, timeframe, chart type, list of all indicators with entity IDs
2. `data_get_study_values` → current numeric values from all visible indicators (RSI, MACD, BBands, EMAs, etc.)
3. `quote_get` → real-time price, OHLC, volume for current symbol

### "What levels/lines/labels are showing?"
Custom Pine indicators draw with `line.new()`, `label.new()`, `table.new()`, `box.new()`. These are invisible to normal data tools. Use:

1. `data_get_pine_lines` → horizontal price levels drawn by indicators (deduplicated, sorted high→low)
2. `data_get_pine_labels` → text annotations with prices (e.g., "PDH 24550", "Bias Long ✓")
3. `data_get_pine_tables` → table data formatted as rows (e.g., session stats, analytics dashboards)
4. `data_get_pine_boxes` → price zones / ranges as {high, low} pairs

Use `study_filter` parameter to target a specific indicator by name substring (e.g., `study_filter: "Profiler"`).

### "Give me price data"
- `data_get_ohlcv` with `summary: true` → compact stats (high, low, range, change%, avg volume, last 5 bars)
- `data_get_ohlcv` without summary → all bars (use `count` to limit, default 100)
- `quote_get` → single latest price snapshot

### "Analyze my chart" (full report workflow)
1. `quote_get` → current price
2. `data_get_study_values` → all indicator readings
3. `data_get_pine_lines` → key price levels from custom indicators
4. `data_get_pine_labels` → labeled levels with context (e.g., "Settlement", "ASN O/U")
5. `data_get_pine_tables` → session stats, analytics tables
6. `data_get_ohlcv` with `summary: true` → price action summary
7. `capture_screenshot` → visual confirmation

### "Change the chart"
- `chart_set_symbol` → switch ticker (e.g., "AAPL", "ES1!", "NYMEX:CL1!")
- `chart_set_timeframe` → switch resolution (e.g., "1", "5", "15", "60", "D", "W")
- `chart_set_type` → switch chart style (Candles, HeikinAshi, Line, Area, Renko, etc.)
- `chart_manage_indicator` → add or remove studies (use full name: "Relative Strength Index", not "RSI")
- `chart_scroll_to_date` → jump to a date (ISO format: "2025-01-15")
- `chart_set_visible_range` → zoom to exact date range (unix timestamps)

### "Work on Pine Script"
1. `pine_set_source` → inject code into editor
2. `pine_smart_compile` → compile with auto-detection + error check
3. `pine_get_errors` → read compilation errors
4. `pine_get_console` → read log.info() output
5. `pine_get_source` → read current code back (WARNING: can be very large for complex scripts)
6. `pine_save` → save to TradingView cloud
7. `pine_new` → create blank indicator/strategy/library
8. `pine_open` → load a saved script by name

### "Practice trading with replay"
1. `replay_start` with `date: "2025-03-01"` → enter replay mode
2. `replay_step` → advance one bar
3. `replay_autoplay` → auto-advance (set speed with `speed` param in ms)
4. `replay_trade` with `action: "buy"/"sell"/"close"` → execute trades
5. `replay_status` → check position, P&L, current date
6. `replay_stop` → return to realtime

### "Screen multiple symbols"
- `batch_run` with `symbols: ["ES1!", "NQ1!", "YM1!"]` and `action: "screenshot"` or `"get_ohlcv"`

### "Draw on the chart"
- `draw_shape` → horizontal_line, trend_line, rectangle, text (pass point + optional point2)
- `draw_list` → see what's drawn
- `draw_remove_one` → remove by ID
- `draw_clear` → remove all

### "Manage alerts"
- `alert_create` → set price alert (condition: "crossing", "greater_than", "less_than")
- `alert_list` → view active alerts
- `alert_delete` → remove alerts

### "Navigate the UI"
- `ui_open_panel` → open/close pine-editor, strategy-tester, watchlist, alerts, trading
- `ui_click` → click buttons by aria-label, text, or data-name
- `layout_switch` → load a saved layout by name
- `ui_fullscreen` → toggle fullscreen
- `capture_screenshot` → take a screenshot (regions: "full", "chart", "strategy_tester")

### "TradingView isn't running"
- `tv_launch` → auto-detect and launch TradingView with CDP on Mac/Win/Linux
- `tv_health_check` → verify connection is working

## Context Management Rules

These tools can return large payloads. Follow these rules to avoid context bloat:

1. **Always use `summary: true` on `data_get_ohlcv`** unless you specifically need individual bars
2. **Always use `study_filter`** on pine tools when you know which indicator you want — don't scan all studies unnecessarily
3. **Never use `verbose: true`** on pine tools unless the user specifically asks for raw drawing data with IDs/colors
4. **Avoid calling `pine_get_source`** on complex scripts — it can return 200KB+. Only read if you need to edit the code.
5. **Avoid calling `data_get_indicator`** on protected/encrypted indicators — their inputs are encoded blobs. Use `data_get_study_values` instead for current values.
6. **Use `capture_screenshot`** for visual context instead of pulling large datasets — a screenshot is ~300KB but gives you the full visual picture
7. **Call `chart_get_state` once** at the start to get entity IDs, then reference them — don't re-call repeatedly
8. **Cap your OHLCV requests** — `count: 20` for quick analysis, `count: 100` for deeper work, `count: 500` only when specifically needed

### Output Size Estimates (compact mode)
| Tool | Typical Output |
|------|---------------|
| `quote_get` | ~200 bytes |
| `data_get_study_values` | ~500 bytes (all indicators) |
| `data_get_pine_lines` | ~1-3 KB per study (deduplicated levels) |
| `data_get_pine_labels` | ~2-5 KB per study (capped at 50) |
| `data_get_pine_tables` | ~1-4 KB per study (formatted rows) |
| `data_get_pine_boxes` | ~1-2 KB per study (deduplicated zones) |
| `data_get_ohlcv` (summary) | ~500 bytes |
| `data_get_ohlcv` (100 bars) | ~8 KB |
| `capture_screenshot` | ~300 bytes (returns file path, not image data) |

## Tool Conventions

- All tools return `{ success: true/false, ... }`
- Entity IDs (from `chart_get_state`) are session-specific — don't cache across sessions
- Pine indicators must be **visible** on chart for pine graphics tools to read their data
- `chart_manage_indicator` requires **full indicator names**: "Relative Strength Index" not "RSI", "Moving Average Exponential" not "EMA", "Bollinger Bands" not "BB"
- Screenshots save to `screenshots/` directory with timestamps
- OHLCV capped at 500 bars, trades at 20 per request
- Pine labels capped at 50 per study by default (pass `max_labels` to override)

## Architecture

```
Claude Code ←→ MCP Server (stdio) ←→ CDP (localhost:9222) ←→ TradingView Desktop (Electron)
```

Pine graphics path: `study._graphics._primitivesCollection.dwglines.get('lines').get(false)._primitivesDataById`

## Decision Tree — Backtest Workflow (NEW)

### "Run a backtest of this strategy"
Prefer the WebSocket path when you have the Pine source — it's faster and doesn't disturb the chart.

1. Source available? → `strategy_backtest_ws({ source, symbol, timeframe, from, to, inputs, properties })`
2. Strategy already attached to chart? → `strategy_tester_configure({ study_id, range: "365d" })` then `strategy_tester_get_summary()`

### "Optimize parameters" / "Find best inputs"
1. WS path (preferred): `strategy_param_sweep_ws({ source, symbol, timeframe, grid })`
2. CDP path: `strategy_tester_sweep({ study_id, param_grid })`

### "Test robustness across time"
- `strategy_walk_forward_ws({ source, symbol, timeframe, windows: [{from, to}, ...] })`

### "Pre-filter the universe before backtesting"
- `tv_scanner_run({ market, columns, filter, sort })` to get candidate symbols

### Backtest-specific context-management rules
1. Always pass `summary: true` on equivalent OHLCV pulls
2. `strategy_tester_get_summary` returns canonical schema — DON'T re-parse TV's localized keys
3. Stale-report banner is auto-clicked by `strategy_tester_*` tools — don't manually click
4. For multi-strategy charts: `strategy_tester_set_active({ study_id })` first; don't fight the tester
5. `data_get_strategy_results` is now backed by the same internal API path as `strategy_tester_get_summary` — both return canonical schema. The latter is preferred (richer)

### Output Size Estimates (NEW tools)
| Tool | Typical Output |
|------|---------------|
| `strategy_tester_get_summary` | ~1-3 KB |
| `strategy_tester_get_inputs` | ~1 KB |
| `strategy_tester_export_trades` (JSON) | ~5-30 KB depending on trade count |
| `strategy_backtest_ws` | ~3-10 KB (compact summary) |
| `strategy_param_sweep_ws` (top-5) | ~2 KB |
| `tv_scanner_run` (50 rows) | ~5-10 KB |
