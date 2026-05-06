/**
 * TradingView scanner endpoint client.
 *
 * The scanner.tradingview.com REST API powers the screener — it accepts a
 * market name, a list of columns (built-in fields and indicator outputs like
 * RSI, ATR, MACD), optional symbol filtering, and returns a row per symbol.
 *
 * We POST the same payload the web screener does and remap the compact `d`
 * arrays back to `{ col_name: value }` objects for ergonomics.
 */

import { tvFetch } from './http.js';

export const DEFAULT_COLUMNS = [
  'name', 'close', 'volume', 'change', 'change_abs',
  'RSI', 'ATR', 'MACD.macd', 'MACD.signal',
  'BB.upper', 'BB.lower',
  'Perf.W', 'Perf.1M', 'Perf.3M', 'Perf.Y',
  'Volatility.W', 'beta_1_year',
  'average_volume_30d_calc', 'relative_volume_10d_calc',
];

export const VALID_MARKETS = [
  'america', 'crypto', 'forex', 'futures', 'bonds', 'cfd', 'coin', 'options', 'global',
  // Common country codes the screener accepts as separate market namespaces.
  'uk', 'germany', 'japan', 'brazil', 'canada', 'australia',
  'france', 'spain', 'italy', 'china', 'india',
];

/**
 * Run a scanner query.
 *
 * Response shape from the API: `{ totalCount, data: [{ s: "EXCH:SYM", d: [...] }] }`.
 * We zip `d` against the requested columns so callers don't need to track index
 * positions.
 */
export async function scan({
  market = 'america',
  symbols,
  columns,
  filter,
  sort,
  range = [0, 50],
  lang = 'en',
} = {}) {
  if (!VALID_MARKETS.includes(market)) {
    // Don't throw — TradingView occasionally adds new markets and we don't
    // want a stale list to block a valid query. Just surface a warning.
    // eslint-disable-next-line no-console
    console.warn(`[scanner] Unknown market "${market}" (not in VALID_MARKETS). Continuing anyway.`);
  }

  const cols = columns && columns.length > 0 ? columns : DEFAULT_COLUMNS;

  const body = {
    markets: [market],
    symbols: {
      query: { types: [] },
      tickers: Array.isArray(symbols) ? symbols : [],
    },
    options: { lang },
    columns: cols,
    range,
  };
  if (filter) body.filter = filter;
  if (sort) body.sort = sort;

  const url = `https://scanner.tradingview.com/${market}/scan`;

  const raw = await tvFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const rows = Array.isArray(raw?.data) ? raw.data : [];
  const data = rows.map((row) => {
    const values = {};
    const d = Array.isArray(row?.d) ? row.d : [];
    for (let i = 0; i < cols.length; i++) {
      values[cols[i]] = d[i];
    }
    return {
      symbol: row?.s,
      values,
      // Keep the zipped pairs available too — useful when callers want a
      // stable ordered list (e.g. CSV export) without re-iterating columns.
      full: cols.map((c, i) => [c, d[i]]),
    };
  });

  return {
    totalCount: typeof raw?.totalCount === 'number' ? raw.totalCount : data.length,
    data,
  };
}

/**
 * Convenience wrapper to quote multiple symbols across all markets at once.
 * Uses the `global` market so callers can mix exchanges/asset classes.
 */
export async function quoteMulti({ symbols, columns } = {}) {
  return scan({
    market: 'global',
    symbols,
    columns: columns || ['name', 'close', 'volume', 'change', 'RSI', 'ATR'],
  });
}
