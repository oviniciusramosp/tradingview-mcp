// MCP tool wrappers for the WebSocket-direct backtest module.
//
// These tools talk to TradingView's data WebSocket directly — they do NOT
// require a chart to be open in TradingView Desktop. Use them for headless
// backtests, parameter sweeps, walk-forward analysis, and bulk OHLCV pulls.

import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as stratWs from '../core/strategy_ws.js';

export function registerWsTools(server) {
  server.tool(
    'strategy_backtest_ws',
    'Run a Pine strategy backtest via WebSocket WITHOUT needing the chart open. Returns metrics + trades + equity in one call.',
    {
      source: z.string().describe('Pine Script source code'),
      symbol: z.string().describe('Symbol (e.g., "BINANCE:BTCUSDT")'),
      timeframe: z.string().optional().describe('Timeframe (e.g., "1h", "4h", "1D"). Default "1D".'),
      from: z.string().optional().describe('Start ISO date or unix seconds'),
      to: z.string().optional().describe('End ISO date or unix seconds'),
      inputs: z.record(z.any()).optional().describe('Pine inputs by key (e.g., { in_4: 20 })'),
      properties: z.record(z.any()).optional().describe('Strategy properties (initial_capital, commission_value, slippage, pyramiding, default_qty_value, ...)'),
      authToken: z.string().optional().describe('TradingView auth token; default unauthorized'),
      cookieHeader: z.string().optional().describe('Optional Cookie header for premium symbols'),
    },
    async (args) => {
      try { return jsonResult(await stratWs.runBacktest(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_param_sweep_ws',
    'Run a parameter sweep over a Pine strategy via WebSocket. Builds the cartesian product of `grid` and runs them with bounded parallelism.',
    {
      source: z.string(),
      symbol: z.string(),
      timeframe: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      grid: z.record(z.array(z.any())).describe('Param grid, e.g., { in_4: [20, 30, 50], in_1: [3, 5] }'),
      baseInputs: z.record(z.any()).optional(),
      properties: z.record(z.any()).optional(),
      parallelism: z.coerce.number().optional().describe('Concurrent backtests (default 4)'),
      authToken: z.string().optional(),
      cookieHeader: z.string().optional(),
    },
    async (args) => {
      try { return jsonResult(await stratWs.paramSweep(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'strategy_walk_forward_ws',
    'Run a Pine strategy across multiple time windows and report mean/std of canonical metrics for robustness checking.',
    {
      source: z.string(),
      symbol: z.string(),
      timeframe: z.string().optional(),
      windows: z.array(z.object({ from: z.string(), to: z.string() })).describe('Array of {from, to} ISO date pairs'),
      inputs: z.record(z.any()).optional(),
      properties: z.record(z.any()).optional(),
      authToken: z.string().optional(),
      cookieHeader: z.string().optional(),
    },
    async (args) => {
      try { return jsonResult(await stratWs.walkForward(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );

  server.tool(
    'data_get_ohlcv_ws',
    'Bulk-pull OHLCV bars over the TradingView data WebSocket — no chart required.',
    {
      symbol: z.string(),
      timeframe: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      count: z.coerce.number().optional().describe('Max bars (default 5000)'),
      authToken: z.string().optional(),
      cookieHeader: z.string().optional(),
    },
    async (args) => {
      try { return jsonResult(await stratWs.getOhlcvBulk(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    },
  );
}
