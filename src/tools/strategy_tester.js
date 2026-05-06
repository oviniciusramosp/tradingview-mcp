/**
 * MCP tool registrations for the `strategy_tester_*` namespace.
 *
 * These wrap core/strategy_tester.js — high-level Strategy Tester orchestration
 * that fills the gaps in the existing chart_* / data_* tools (no auto-recalc,
 * no label-based input resolution, no signal-categorized trade breakdown,
 * no full-grid sweep).
 */

import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/strategy_tester.js';

const RANGE_PRESETS = ['7d', '30d', '90d', '365d', 'ytd', 'all', 'from_chart'];

// Range can be a preset string or a { from, to } ISO-date object.
const rangeSchema = z.union([
  z.enum(RANGE_PRESETS),
  z.object({
    from: z.string().describe('Start date (ISO 8601, e.g. "2024-01-15")'),
    to: z.string().describe('End date (ISO 8601, e.g. "2024-12-31")'),
  }),
]);

export function registerStrategyTesterTools(server) {
  server.tool(
    'strategy_tester_configure',
    'configure(study_id?, timeframe?, range) — one-shot replacement for chart_set_symbol + chart_set_timeframe + manual range picker. Selects the active strategy (hides others), sets timeframe, applies a backtest range preset or custom dates, and waits for the report to recalculate.',
    {
      study_id: z.string().optional().describe('Strategy entity_id to make active. Hides all other strategies on the chart.'),
      timeframe: z.string().optional().describe('Resolution (e.g. "5", "60", "1D")'),
      range: rangeSchema.optional().describe('Backtest range — preset ("7d","30d","90d","365d","ytd","all","from_chart") OR { from, to } ISO dates.'),
    },
    async (args) => {
      try { return jsonResult(await core.configure(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_set_active',
    'set_active(study_id) — make a strategy the active one in the Strategy Tester (hides every other is_price_study=false source so the tester focuses on the target).',
    {
      study_id: z.string().describe('Strategy entity_id to focus.'),
    },
    async (args) => {
      try { return jsonResult(await core.setActive(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_set_backtest_range',
    'set_backtest_range(preset?, from?, to?) — change the Strategy Tester date range without touching the chart timeframe. Use a preset OR explicit ISO dates.',
    {
      preset: z.enum(RANGE_PRESETS).optional().describe('Preset: 7d, 30d, 90d, 365d, ytd, all, from_chart'),
      from: z.string().optional().describe('Custom start date (ISO 8601). Required with `to`.'),
      to: z.string().optional().describe('Custom end date (ISO 8601). Required with `from`.'),
    },
    async (args) => {
      try { return jsonResult(await core.setBacktestRange(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_set_inputs',
    'set_inputs(entity_id, inputs) — apply strategy inputs by id OR human-readable label (e.g. "TP1 Allocation %"). Auto-resolves labels via metaInfo().inputs and waits for the report to refresh. Returns which keys were unresolved.',
    {
      entity_id: z.string().describe('Strategy entity_id.'),
      inputs: z.record(z.any()).describe('Object whose keys are input ids ("in_4") or labels ("TP1 Allocation %") with the new values.'),
    },
    async (args) => {
      try { return jsonResult(await core.setInputs(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_get_inputs',
    'get_inputs(entity_id) — introspect strategy inputs: id, name, type (integer/float/bool/source/...), options, min/max/step, current value. Use this before set_inputs to discover label↔id mapping.',
    {
      entity_id: z.string().describe('Strategy entity_id.'),
    },
    async (args) => {
      try { return jsonResult(await core.getInputs(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_get_summary',
    'get_summary(entity_id?, include_trades?) — pull strategy report normalized into a canonical schema (net_profit, profit_factor, win_rate_pct, max_drawdown_pct, sharpe, sortino, ...). Auto-detects the strategy if entity_id is omitted. Includes signal-categorized exit breakdown (Full SL / TP1 / TP2 / BE / Trailing) and unique-entry counts. Defensive ensureReportFresh() is called first.',
    {
      entity_id: z.string().optional().describe('Strategy entity_id. Omit to auto-detect.'),
      include_trades: z.coerce.boolean().optional().describe('Include trade-level breakdown (default true).'),
    },
    async (args) => {
      try { return jsonResult(await core.getSummary(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_export_trades',
    'export_trades(entity_id?, format?) — export ALL strategy trades (uncapped). format="json" returns a deeply-serialized array with categorized exit_type per trade + summary. format="xlsx" triggers TradingView\'s "Download data as XLSX" via the strategy header menu (file lands in ~/Downloads).',
    {
      entity_id: z.string().optional().describe('Strategy entity_id. Omit to auto-detect.'),
      format: z.enum(['json', 'xlsx']).optional().describe('Output format (default "json").'),
    },
    async (args) => {
      try { return jsonResult(await core.exportTrades(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_tester_sweep',
    'sweep(symbols?, timeframes?, param_grid?, study_id, on_each?) — run a full backtest grid: cartesian product of symbols × timeframes × param_grid values, capturing the canonical metric schema for each combo. Replaces the broken batch_run for strategy results. Returns sorted top-5 by net_profit_pct.',
    {
      symbols: z.array(z.string()).optional().describe('Symbols to sweep (e.g. ["BINANCE:BTCUSDT", "BINANCE:ETHUSDT"]). Omit to keep current symbol.'),
      timeframes: z.array(z.string()).optional().describe('Timeframes to sweep (e.g. ["5","15","60"]). Omit to keep current timeframe.'),
      param_grid: z.record(z.array(z.any())).optional().describe('Object whose keys are input ids/labels and values are arrays — cartesian product is run.'),
      study_id: z.string().describe('Strategy entity_id to sweep.'),
      on_each: z.array(z.string()).optional().describe('Extra data per iteration. Pass ["breakdown"] to include trade-exit breakdown per combo.'),
    },
    async (args) => {
      try { return jsonResult(await core.sweep(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );
}
