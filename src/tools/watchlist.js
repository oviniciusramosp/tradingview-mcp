import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/watchlist.js';

export function registerWatchlistTools(server) {
  server.tool('watchlist_get', 'Get all symbols from the current TradingView watchlist with last price, change, and change%. If `name` is supplied, switches to that named watchlist first (atomic switch+get).', {
    name: z.string().optional().describe('Optional: switch to this named watchlist first. Case-insensitive substring match.'),
  }, async ({ name } = {}) => {
    try {
      if (name) {
        const sw = await core.switch_({ name });
        if (!sw.success) return jsonResult(sw, true);
      }
      return jsonResult(await core.get());
    }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('watchlist_list', 'List all saved TradingView watchlists. Returns the active watchlist name and an array of {name, is_active} entries for each saved list visible in the dropdown menu.', {}, async () => {
    try { return jsonResult(await core.list()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('watchlist_switch', 'Switch the active TradingView watchlist by name. Match is case-insensitive substring against the names from watchlist_list. Returns { success, active, requested }.', {
    name: z.string().describe('Watchlist name to switch to (e.g., "V36 LONG", "V1 Short"). Case-insensitive substring match.'),
  }, async ({ name }) => {
    try { return jsonResult(await core.switch_({ name })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('watchlist_add', 'Add a symbol to the TradingView watchlist', {
    symbol: z.string().describe('Symbol to add (e.g., AAPL, BTCUSD, ES1!, NYMEX:CL1!)'),
  }, async ({ symbol }) => {
    try { return jsonResult(await core.add({ symbol })); }
    catch (err) {
      // Try to close any open search/input on error
      try {
        const { getClient } = await import('../connection.js');
        const c = await getClient();
        await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      } catch (_) {}
      return jsonResult({ success: false, error: err.message }, true);
    }
  });
}
