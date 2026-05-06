import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerHealthTools } from './tools/health.js';
import { registerChartTools } from './tools/chart.js';
import { registerPineTools } from './tools/pine.js';
import { registerDataTools } from './tools/data.js';
import { registerCaptureTools } from './tools/capture.js';
import { registerDrawingTools } from './tools/drawing.js';
import { registerAlertTools } from './tools/alerts.js';
import { registerBatchTools } from './tools/batch.js';
import { registerReplayTools } from './tools/replay.js';
import { registerIndicatorTools } from './tools/indicators.js';
import { registerWatchlistTools } from './tools/watchlist.js';
import { registerUiTools } from './tools/ui.js';
import { registerPaneTools } from './tools/pane.js';
import { registerTabTools } from './tools/tab.js';
import { registerStrategyTesterTools } from './tools/strategy_tester.js';
import { registerHttpTools } from './tools/http.js';
import { registerWsTools } from './tools/ws.js';

const server = new McpServer(
  {
    name: 'tradingview',
    version: '2.0.0',
    description: 'AI-assisted TradingView chart analysis and Pine Script development via Chrome DevTools Protocol',
  },
  {
    instructions: `TradingView MCP — tools for reading and controlling TradingView Desktop chart, plus server-side backtest via WebSocket.

TOOL SELECTION GUIDE:

Reading the chart:
- chart_get_state → symbol, timeframe, indicator entity IDs (call first)
- data_get_study_values → numeric values of all visible indicators
- quote_get → real-time price snapshot
- data_get_ohlcv → bar data. ALWAYS pass summary=true unless you need individual bars
- data_export_full → ONE call returns OHLCV + every study series aligned per bar (replaces per-bar valueAt loops)
- chart_get_scale_info → log/lin, precision, min_tick (for normalizing equity curves)

Reading custom Pine indicator output:
- data_get_pine_lines / labels / tables / boxes — pass study_filter to target one indicator. Indicator must be VISIBLE.

Changing the chart (auto-clicks "Update report" banner if a strategy is attached):
- chart_set_symbol, chart_set_timeframe, chart_set_type
- chart_manage_indicator → use FULL names: "Relative Strength Index" not "RSI"
- indicator_set_inputs → accepts BOTH IDs (in_4) and labels ("TP1 Allocation %"). Auto-recalc.
- indicator_get_inputs → introspect available labels/IDs/types/min/max for a study

Strategy backtesting (HIGH-LEVEL — preferred over manual tools):
- strategy_tester_configure({ study_id, timeframe, range:"365d" }) → set strategy + TF + tester range, auto-recalc
- strategy_tester_get_summary → CANONICAL metrics (net_profit_pct, profit_factor, win_rate_pct, max_drawdown_pct, ...) + exit-type breakdown (FULL_SL/TP1/TP2/BE_AFTER_TP1)
- strategy_tester_set_inputs({ entity_id, inputs:{ "TP1 Allocation %": 90 } }) → label-aware
- strategy_tester_set_active({ study_id }) → focus a strategy in multi-strategy charts
- strategy_tester_set_backtest_range({ preset:"365d" }) → tester date range
- strategy_tester_export_trades → JSON with parsed exit_type per trade
- strategy_tester_sweep({ symbols, param_grid }) → replaces broken batch_run

Strategy backtesting WITHOUT chart (server-side WebSocket — fastest, no UI):
- strategy_backtest_ws({ source, symbol, timeframe, from, to, inputs }) → metrics+trades+equity in ONE call, no chart needed
- strategy_param_sweep_ws({ source, grid }) → parallel sweep
- strategy_walk_forward_ws({ source, windows }) → robustness across windows
- data_get_ohlcv_ws → bulk OHLCV without chart

Authenticated HTTP (reuses Electron's cookies):
- tv_scanner_run({ market, columns, filter }) → pre-filter universe (replaces symbol-by-symbol chart switching)
- pine_get_by_id → fetch a published Pine script's source
- pine_list_filtered → list saved/published/favorites

Pine Script development:
- pine_check → compile via TV server (NO chart needed) — use as STEP 0 always
- pine_set_source → pine_smart_compile → pine_get_errors → pine_get_console
- WARNING: pine_get_source can return 200KB+ — avoid unless editing

Other:
- capture_screenshot, replay_start/step/trade/stop, draw_shape, alert_*, tv_launch, layout_list/switch

CONTEXT MANAGEMENT:
- summary=true on data_get_ohlcv
- study_filter on pine tools when you know the target
- canonical=true (default) on data_get_strategy_results — DON'T re-parse localized keys
- "Update report" banner is auto-handled by strategy_tester_* / chart_set_* / indicator_set_inputs
- For server-side backtest, prefer strategy_backtest_ws (no chart UI, fastest)
- Call chart_get_state ONCE at start, reuse entity IDs`,
  }
);

// Register all tool groups
registerHealthTools(server);
registerChartTools(server);
registerPineTools(server);
registerDataTools(server);
registerCaptureTools(server);
registerDrawingTools(server);
registerAlertTools(server);
registerBatchTools(server);
registerReplayTools(server);
registerIndicatorTools(server);
registerWatchlistTools(server);
registerUiTools(server);
registerPaneTools(server);
registerTabTools(server);
registerStrategyTesterTools(server);
registerHttpTools(server);
registerWsTools(server);

// Startup notice (stderr so it doesn't interfere with MCP stdio protocol)
process.stderr.write('⚠  tradingview-mcp  |  Unofficial tool. Not affiliated with TradingView Inc. or Anthropic.\n');
process.stderr.write('   Ensure your usage complies with TradingView\'s Terms of Use.\n\n');

// Start stdio transport
const transport = new StdioServerTransport();
await server.connect(transport);
