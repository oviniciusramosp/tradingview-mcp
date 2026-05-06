// High-level orchestration around `TVWebSocketClient` for strategy backtests.
//
// Exposed entry points:
//   - runBacktest:    single-shot backtest (open WS, run, close)
//   - paramSweep:     cartesian-product parameter sweep with bounded parallelism
//   - walkForward:    backtest in N time windows with mean/std robustness summary
//   - getOhlcvBulk:   bulk OHLCV pull via WS (no chart open required)
//
// All metrics returned by TradingView vary in casing/locale across versions.
// `canonicalize()` maps the most common names into a stable shape so callers
// can rely on the same keys regardless of where the data came from.

import { TVWebSocketClient } from './ws_client.js';

// ----------------------------------------------------------------- canonical

const PCT_KEYS = new Set([
  'net_profit_pct', 'win_rate_pct', 'max_drawdown_pct', 'avg_trade_pct',
]);

/**
 * Lenient mapping of TV performance keys to canonical names. Returns a plain
 * flat object; unknown keys are still preserved under `_extra`.
 */
export function canonicalize(performance) {
  if (!performance || typeof performance !== 'object') return {};
  // TV report payload usually splits into `all`, `long`, `short`. Use `all`
  // when present; otherwise treat the whole thing as flat.
  const all = performance.all ?? performance.allTrades ?? performance;

  // A small synonym map. Each canonical key has a list of TV variants.
  const synonyms = {
    net_profit:        ['netProfit', 'net_profit', 'NetProfit'],
    net_profit_pct:    ['netProfitPercent', 'netProfitPct', 'net_profit_pct'],
    profit_factor:     ['profitFactor', 'profit_factor', 'ProfitFactor'],
    win_rate_pct:      ['percentProfitable', 'winRate', 'win_rate_pct', 'percentProfitablePct'],
    max_drawdown_abs:  ['maxDrawdown', 'max_drawdown', 'MaxDrawdown'],
    max_drawdown_pct:  ['maxDrawdownPercent', 'maxDrawdownPct', 'max_drawdown_pct'],
    total_trades:      ['totalTrades', 'numberOfTrades', 'total_trades'],
    sharpe:            ['sharpeRatio', 'sharpe'],
    sortino:           ['sortinoRatio', 'sortino'],
    avg_trade_pct:     ['avgTradePercent', 'avg_trade_pct', 'averageTradePercent'],
    avg_trade:         ['avgTrade', 'averageTrade'],
    gross_profit:      ['grossProfit', 'gross_profit'],
    gross_loss:        ['grossLoss', 'gross_loss'],
  };

  const out = {};
  const usedSourceKeys = new Set();
  for (const [canonical, names] of Object.entries(synonyms)) {
    for (const n of names) {
      if (all[n] !== undefined) {
        let val = all[n];
        // Normalise pct values: TV sometimes returns 0..1, sometimes 0..100.
        if (PCT_KEYS.has(canonical) && typeof val === 'number' && Math.abs(val) <= 1.5) {
          val = val * 100;
        }
        out[canonical] = val;
        usedSourceKeys.add(n);
        break;
      }
    }
  }

  const extra = {};
  for (const [k, v] of Object.entries(all)) {
    if (!usedSourceKeys.has(k)) extra[k] = v;
  }
  if (Object.keys(extra).length) out._extra = extra;
  return out;
}

// ----------------------------------------------------------------- helpers

async function withClient(opts, fn) {
  const client = new TVWebSocketClient({
    authToken: opts.authToken,
    cookieHeader: opts.cookieHeader,
  });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    client.close();
  }
}

/** Cartesian product of an object of arrays. */
function cartesian(grid) {
  const keys = Object.keys(grid);
  if (!keys.length) return [{}];
  let combos = [{}];
  for (const k of keys) {
    const next = [];
    for (const c of combos) {
      for (const v of grid[k]) next.push({ ...c, [k]: v });
    }
    combos = next;
  }
  return combos;
}

/** Bounded-parallelism map. */
async function pMap(items, mapper, concurrency = 4) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(concurrency, items.length || 1)).fill(null).map(async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      try { results[idx] = await mapper(items[idx], idx); }
      catch (err) { results[idx] = { __error: err.message }; }
    }
  });
  await Promise.all(workers);
  return results;
}

function mean(xs) {
  const arr = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x));
  if (!arr.length) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}
function std(xs) {
  const arr = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x));
  if (arr.length < 2) return null;
  const m = mean(arr);
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1));
}

// --------------------------------------------------------------- entry points

export async function runBacktest({
  source, symbol, timeframe, from, to, inputs, properties, authToken, cookieHeader,
}) {
  return withClient({ authToken, cookieHeader }, async (client) => {
    const res = await client.runStrategyBacktest({
      source, symbol, timeframe, from, to, inputs, properties,
    });
    const metrics = canonicalize(res.performance);
    return { ...res, metrics };
  });
}

export async function paramSweep({
  source, symbol, timeframe, from, to, properties,
  grid, baseInputs = {}, parallelism = 4, authToken, cookieHeader,
}) {
  if (!grid || typeof grid !== 'object') throw new Error('grid is required');
  const combos = cartesian(grid);

  const results = await pMap(combos, async (params) => {
    const inputs = { ...baseInputs, ...params };
    try {
      const res = await runBacktest({
        source, symbol, timeframe, from, to, inputs, properties, authToken, cookieHeader,
      });
      const metrics = res.metrics ?? canonicalize(res.performance);
      return {
        params,
        metrics,
        total_trades: metrics.total_trades ?? null,
        net_profit_pct: metrics.net_profit_pct ?? null,
        net_profit: metrics.net_profit ?? null,
        profit_factor: metrics.profit_factor ?? null,
        win_rate_pct: metrics.win_rate_pct ?? null,
        max_drawdown_pct: metrics.max_drawdown_pct ?? null,
      };
    } catch (err) {
      return { params, error: err.message };
    }
  }, parallelism);

  const ranked = results
    .filter((r) => r && r.net_profit_pct !== null && r.net_profit_pct !== undefined && !r.error)
    .sort((a, b) => (b.net_profit_pct ?? -Infinity) - (a.net_profit_pct ?? -Infinity));

  return {
    total: combos.length,
    results,
    top: ranked.slice(0, 5),
  };
}

export async function walkForward({
  source, symbol, timeframe, windows, properties, inputs,
  authToken, cookieHeader,
}) {
  if (!Array.isArray(windows) || !windows.length) {
    throw new Error('windows must be a non-empty array of {from, to}');
  }
  const perWindow = [];
  for (const win of windows) {
    try {
      const res = await runBacktest({
        source, symbol, timeframe, from: win.from, to: win.to, inputs, properties,
        authToken, cookieHeader,
      });
      perWindow.push({
        window: win,
        metrics: res.metrics ?? canonicalize(res.performance),
        total_trades: res.metrics?.total_trades ?? null,
      });
    } catch (err) {
      perWindow.push({ window: win, error: err.message });
    }
  }

  const collect = (key) => perWindow.map((w) => w?.metrics?.[key]).filter((x) => x !== undefined);
  const robustness = {
    net_profit_pct:    { mean: mean(collect('net_profit_pct')),    std: std(collect('net_profit_pct')) },
    profit_factor:     { mean: mean(collect('profit_factor')),     std: std(collect('profit_factor')) },
    max_drawdown_pct:  { mean: mean(collect('max_drawdown_pct')),  std: std(collect('max_drawdown_pct')) },
    win_rate_pct:      { mean: mean(collect('win_rate_pct')),      std: std(collect('win_rate_pct')) },
  };

  return {
    windows: perWindow.length,
    per_window: perWindow,
    robustness,
  };
}

export async function getOhlcvBulk({
  symbol, timeframe = '1D', from, to, count = 5000,
  authToken, cookieHeader,
}) {
  return withClient({ authToken, cookieHeader }, async (client) => {
    const res = await client.getOHLCV({ symbol, timeframe, count, from, to });
    return { success: true, ...res, count: res.bars.length };
  });
}
