/**
 * MCP tool wrappers for the authenticated HTTP modules:
 *   - tv_scanner_run / tv_scanner_quote_multi : screener queries
 *   - pine_get_by_id / pine_list_filtered     : Pine script library access
 *   - tv_get_cookies                          : debug helper for live cookies
 *
 * Each tool wraps results in `{ success: true, ... }` and surfaces errors as
 * `{ success: false, error }` via the shared jsonResult helper.
 */

import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as scanner from '../core/scanner.js';
import * as pineFacade from '../core/pine_facade.js';
import * as http from '../core/http.js';

/**
 * Best-effort JSON parser for tool args that arrive as JSON strings (filter,
 * sort). If the value is already an object, pass through. If it's a string,
 * try to parse — fall back to throwing a friendly error.
 */
function parseJsonArg(value, name) {
  if (value == null) return undefined;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON for ${name}: ${err.message}`);
    }
  }
  return value;
}

export function registerHttpTools(server) {
  server.tool(
    'tv_scanner_run',
    'Run a TradingView screener query. Returns rows with columns mapped to named values (RSI, ATR, MACD, etc.). Use for multi-symbol scans, market screening, and quote aggregation.',
    {
      market: z.string().optional().describe('Market namespace (e.g. america, crypto, forex, global). Default: america.'),
      symbols: z.array(z.string()).optional().describe('Optional list of tickers to filter (e.g. ["BINANCE:BTCUSDT","NASDAQ:AAPL"]).'),
      columns: z.array(z.string()).optional().describe('Columns to retrieve. Defaults to a useful preset (name, close, volume, RSI, ATR, MACD, BB, perf, volatility).'),
      filter: z.string().optional().describe('Optional JSON-encoded filter array (passed through to the scanner API).'),
      sort: z.string().optional().describe('Optional JSON-encoded sort object (passed through to the scanner API).'),
      range: z.array(z.number()).optional().describe('Pagination range [start, end]. Default [0, 50].'),
      lang: z.string().optional().describe('Language code (default "en").'),
    },
    async (args) => {
      try {
        const result = await scanner.scan({
          market: args.market,
          symbols: args.symbols,
          columns: args.columns,
          filter: parseJsonArg(args.filter, 'filter'),
          sort: parseJsonArg(args.sort, 'sort'),
          range: args.range,
          lang: args.lang,
        });
        return jsonResult({ success: true, ...result });
      } catch (err) {
        return jsonResult({ success: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'tv_scanner_quote_multi',
    'Quote multiple symbols at once via the global scanner. Faster than calling quote_get per symbol when you need a batch.',
    {
      symbols: z.array(z.string()).describe('Tickers to quote, e.g. ["BINANCE:BTCUSDT","NASDAQ:AAPL"].'),
      columns: z.array(z.string()).optional().describe('Optional column overrides (default: name, close, volume, change, RSI, ATR).'),
    },
    async ({ symbols, columns }) => {
      try {
        const result = await scanner.quoteMulti({ symbols, columns });
        return jsonResult({ success: true, ...result });
      } catch (err) {
        return jsonResult({ success: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'pine_get_by_id',
    'Fetch a Pine script source and metadata by scriptIdPart from pine-facade. Use after pine_list_filtered to retrieve the source.',
    {
      id: z.string().describe('The scriptIdPart returned by pine_list_filtered.'),
      version: z.string().optional().describe('Version label (default "last").'),
    },
    async ({ id, version }) => {
      try {
        const result = await pineFacade.getScript({ id, version });
        return jsonResult({ success: true, script: result });
      } catch (err) {
        return jsonResult({ success: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'pine_list_filtered',
    'List the user\'s Pine scripts from pine-facade, filtered by category (saved | published | favorites).',
    {
      filter: z.enum(['saved', 'published', 'favorites']).optional().describe('Category filter (default "saved").'),
    },
    async ({ filter }) => {
      try {
        const scripts = await pineFacade.listScripts({ filter });
        const count = Array.isArray(scripts) ? scripts.length : undefined;
        return jsonResult({ success: true, count, scripts });
      } catch (err) {
        return jsonResult({ success: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'tv_get_cookies',
    'Inspect the live TradingView cookies pulled from the running Desktop session. Values are truncated to 8 chars unless reveal=true. Useful for debugging auth issues.',
    {
      urls: z.array(z.string()).optional().describe('URLs to scope the cookie query to (default ["https://www.tradingview.com"]).'),
      reveal: z.boolean().optional().describe('If true, return full cookie values. Defaults to false to avoid leaking session tokens.'),
    },
    async ({ urls, reveal }) => {
      try {
        const { cookies } = await http.getCookies(urls ? { urls } : undefined);
        const list = (cookies || []).map((c) => {
          const value = reveal
            ? c.value
            : (typeof c.value === 'string' ? c.value.slice(0, 8) : c.value);
          return {
            name: c.name,
            value,
            domain: c.domain,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
          };
        });
        return jsonResult({ success: true, count: list.length, cookies: list });
      } catch (err) {
        return jsonResult({ success: false, error: err.message }, true);
      }
    }
  );
}
