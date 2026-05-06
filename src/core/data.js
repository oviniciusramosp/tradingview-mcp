/**
 * Core data access logic.
 */
import { evaluate, evaluateAsync, KNOWN_PATHS, safeString } from '../connection.js';

const MAX_OHLCV_BARS = 500;
const MAX_TRADES = 500; // raised from 20 — strategies routinely have hundreds of trades
const CHART_API = KNOWN_PATHS.chartApi;
const BARS_PATH = KNOWN_PATHS.mainSeriesBars;

// ── Canonical metric schema ──
// TradingView returns localized/cosmetic keys ("Net Profit", "Net profit (USD)").
// We map them to a stable schema so downstream code doesn't have to re-parse.
const METRIC_KEY_MAP = [
  // [canonical, [aliases...]]
  ['net_profit',         ['Net Profit', 'Net profit', 'netProfit', 'Net profit (USD)', 'Total P&L', 'totalPnL']],
  ['net_profit_pct',     ['Net Profit %', 'Net profit %', 'netProfitPercent', 'Total P&L %']],
  ['profit_factor',      ['Profit Factor', 'Profit factor', 'profitFactor']],
  ['win_rate_pct',       ['Percent Profitable', 'Profitable trades', 'Win Rate', 'percentProfitable', 'winRate']],
  ['max_drawdown_pct',   ['Max Drawdown %', 'Max equity drawdown %', 'maxDrawdownPercent', 'Max equity drawdown']],
  ['max_drawdown_abs',   ['Max Drawdown', 'maxDrawdown', 'Max equity drawdown (USD)']],
  ['total_trades',       ['Total Trades', 'Total trades', 'totalTrades', 'Total Closed Trades', 'totalOpenTrades']],
  ['sharpe',             ['Sharpe Ratio', 'sharpeRatio', 'Sharpe']],
  ['sortino',            ['Sortino Ratio', 'sortinoRatio', 'Sortino']],
  ['avg_trade_pct',      ['Avg Trade %', 'Avg trade %', 'avgTradePercent', 'Average Trade']],
  ['avg_winner_pct',     ['Avg Winning Trade %', 'Avg winning trade %', 'avgWinningTradePercent']],
  ['avg_loser_pct',      ['Avg Losing Trade %', 'Avg losing trade %', 'avgLosingTradePercent']],
  ['max_consecutive_losses', ['Max Consecutive Losses', 'Max consecutive losses', 'maxConsecutiveLosses']],
  ['gross_profit',       ['Gross Profit', 'grossProfit']],
  ['gross_loss',         ['Gross Loss', 'grossLoss']],
];

function normMetricKey(key) {
  const k = String(key || '').trim();
  for (const [canonical, aliases] of METRIC_KEY_MAP) {
    if (aliases.includes(k) || aliases.some(a => a.toLowerCase() === k.toLowerCase())) return canonical;
  }
  return null;
}

function parseMetricNumber(val) {
  if (typeof val === 'number') return val;
  if (typeof val !== 'string') return null;
  const s = val.replace(/[%,\s$€¥£]/g, '').replace(/[()]/g, '');
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

export function canonicalizeMetrics(rawMetrics) {
  const canonical = {};
  const remaining = {};
  for (const [k, v] of Object.entries(rawMetrics || {})) {
    const norm = normMetricKey(k);
    if (norm && canonical[norm] === undefined) {
      const num = parseMetricNumber(v);
      canonical[norm] = num !== null ? num : v;
    } else {
      remaining[k] = v;
    }
  }
  return { canonical, raw_remaining: remaining };
}

// Deep unwrap a TradingView WatchedValue / Promise-ish container, up to N levels.
const UNWRAP_HELPER = `
  function __unwrap(v, depth) {
    if (depth === undefined) depth = 0;
    if (depth > 4 || v === null || v === undefined) return v;
    if (typeof v === 'object' && typeof v.value === 'function') return __unwrap(v.value(), depth + 1);
    if (typeof v === 'object' && typeof v.spawn === 'function' && typeof v._value !== 'undefined') return __unwrap(v._value, depth + 1);
    return v;
  }
`;

function buildGraphicsJS(collectionName, mapKey, filter) {
  return `
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      var filter = ${safeString(filter || '')};
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          if (filter && name.indexOf(filter) === -1) continue;
          var g = s._graphics;
          if (!g || !g._primitivesCollection) continue;
          var pc = g._primitivesCollection;
          var items = [];
          try {
            var outer = pc.${collectionName};
            if (outer) {
              var inner = outer.get('${mapKey}');
              if (inner) {
                var coll = inner.get(false);
                if (coll && coll._primitivesDataById && coll._primitivesDataById.size > 0) {
                  coll._primitivesDataById.forEach(function(v, id) { items.push({id: id, raw: v}); });
                }
              }
            }
          } catch(e) {}
          if (items.length === 0 && '${collectionName}' === 'dwgtablecells') {
            try {
              var tcOuter = pc.dwgtablecells;
              if (tcOuter) {
                var tcColl = tcOuter.get('tableCells');
                if (tcColl && tcColl._primitivesDataById && tcColl._primitivesDataById.size > 0) {
                  tcColl._primitivesDataById.forEach(function(v, id) { items.push({id: id, raw: v}); });
                }
              }
            } catch(e) {}
          }
          if (items.length > 0) results.push({name: name, count: items.length, items: items});
        } catch(e) {}
      }
      return results;
    })()
  `;
}

export async function getOhlcv({ count, summary } = {}) {
  const limit = Math.min(count || 100, MAX_OHLCV_BARS);
  let data;
  try {
    data = await evaluate(`
      (function() {
        var bars = ${BARS_PATH};
        if (!bars || typeof bars.lastIndex !== 'function') return null;
        var result = [];
        var end = bars.lastIndex();
        var start = Math.max(bars.firstIndex(), end - ${limit} + 1);
        for (var i = start; i <= end; i++) {
          var v = bars.valueAt(i);
          if (v) result.push({time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] || 0});
        }
        return {bars: result, total_bars: bars.size(), source: 'direct_bars'};
      })()
    `);
  } catch { data = null; }

  if (!data || !data.bars || data.bars.length === 0) {
    throw new Error('Could not extract OHLCV data. The chart may still be loading.');
  }

  if (summary) {
    const bars = data.bars;
    const highs = bars.map(b => b.high);
    const lows = bars.map(b => b.low);
    const volumes = bars.map(b => b.volume);
    const first = bars[0];
    const last = bars[bars.length - 1];
    return {
      success: true, bar_count: bars.length,
      period: { from: first.time, to: last.time },
      open: first.open, close: last.close,
      high: Math.max(...highs), low: Math.min(...lows),
      range: Math.round((Math.max(...highs) - Math.min(...lows)) * 100) / 100,
      change: Math.round((last.close - first.open) * 100) / 100,
      change_pct: Math.round(((last.close - first.open) / first.open) * 10000) / 100 + '%',
      avg_volume: Math.round(volumes.reduce((a, b) => a + b, 0) / volumes.length),
      last_5_bars: bars.slice(-5),
    };
  }

  return { success: true, bar_count: data.bars.length, total_available: data.total_bars, source: data.source, bars: data.bars };
}

export async function getIndicator({ entity_id }) {
  const data = await evaluate(`
    (function() {
      var api = ${CHART_API};
      var study = api.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var result = { name: null, inputs: null, visible: null };
      try { result.visible = study.isVisible(); } catch(e) {}
      try { result.inputs = study.getInputValues(); } catch(e) { result.inputs_error = e.message; }
      return result;
    })()
  `);

  if (data?.error) throw new Error(data.error);

  let inputs = data?.inputs;
  if (Array.isArray(inputs)) {
    inputs = inputs.filter(inp => {
      if (inp.id === 'text' && typeof inp.value === 'string' && inp.value.length > 200) return false;
      if (typeof inp.value === 'string' && inp.value.length > 500) return false;
      return true;
    });
  }
  return { success: true, entity_id, visible: data?.visible, inputs };
}

export async function getStrategyResults({ entity_id, fallback_to_dom = true, canonical = true } = {}) {
  // Internal-API path first. Robust unwrap (up to 4 nesting levels of WatchedValue/Promise).
  // Optional fallback: if internal API returns empty, scrape DOM panel innerText.
  const idArg = entity_id ? safeString(entity_id) : 'null';
  const apiResult = await evaluate(`
    (function() {
      try {
        ${UNWRAP_HELPER}
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        var targetId = ${idArg};
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (!s.metaInfo) continue;
          if (targetId) {
            var sId = (typeof s.id === 'function') ? s.id() : s.id;
            if (sId !== targetId) continue;
          } else {
            // Strategy detection: tem reportData/ordersData/performance (NOT relying on is_price_study)
            if (!s.reportData && !s.performance) continue;
          }
          strat = s; break;
        }
        if (!strat) return { metrics: {}, source: 'internal_api', error: 'No strategy found on chart.' };

        var metrics = {};
        // Try reportData() (preferred — newer API)
        try {
          if (strat.reportData) {
            var rd = typeof strat.reportData === 'function' ? strat.reportData() : strat.reportData;
            rd = __unwrap(rd);
            if (rd && typeof rd === 'object') {
              for (var k in rd) {
                if (!Object.prototype.hasOwnProperty.call(rd, k)) continue;
                var v = __unwrap(rd[k]);
                if (v === null || v === undefined || typeof v === 'function') continue;
                if (typeof v === 'object') {
                  // Nested: try a couple of common keys, otherwise stringify scalar leafs
                  for (var kk in v) {
                    if (!Object.prototype.hasOwnProperty.call(v, kk)) continue;
                    var vv = __unwrap(v[kk]);
                    if (vv !== null && vv !== undefined && typeof vv !== 'function' && typeof vv !== 'object') {
                      metrics[k + '.' + kk] = vv;
                    }
                  }
                  continue;
                }
                metrics[k] = v;
              }
            }
          }
        } catch(e) { /* fall through to performance() */ }

        // Fallback: performance()
        if (Object.keys(metrics).length === 0 && strat.performance) {
          try {
            var perf = strat.performance();
            perf = __unwrap(perf);
            if (perf && typeof perf === 'object') {
              for (var pk in perf) {
                if (!Object.prototype.hasOwnProperty.call(perf, pk)) continue;
                var pv = __unwrap(perf[pk]);
                if (pv !== null && pv !== undefined && typeof pv !== 'function' && typeof pv !== 'object') {
                  metrics[pk] = pv;
                }
              }
            }
          } catch(e) {}
        }

        var stratName = '';
        try { stratName = strat.metaInfo().description || strat.metaInfo().shortDescription || ''; } catch(e) {}
        var stratId = null;
        try { stratId = strat.id ? (typeof strat.id === 'function' ? strat.id() : strat.id) : null; } catch(e) {}

        return { metrics: metrics, source: 'internal_api', strategy_name: stratName, strategy_id: stratId };
      } catch(e) { return { metrics: {}, source: 'internal_api', error: e.message }; }
    })()
  `);

  let metrics = apiResult?.metrics || {};

  // DOM fallback if internal API came back empty
  if (Object.keys(metrics).length === 0 && fallback_to_dom) {
    const domResult = await evaluate(`
      (function() {
        var panel = document.querySelector('[data-name="backtesting"]') || document.querySelector('[class*="strategyReport"]');
        if (!panel) return {};
        var lines = (panel.innerText || '').split('\\n').map(function(s){return s.trim();}).filter(Boolean);
        var out = {};
        function pick(k) { var i = lines.findIndex(function(x){return x === k;}); if (i >= 0 && i+1 < lines.length) out[k] = lines[i+1]; }
        ['Total P&L','Total trades','Profitable trades','Profit factor','Max equity drawdown',
         'Net Profit','Total Trades','Win Rate','Sharpe Ratio','Sortino Ratio',
         'Avg Trade','Max Drawdown','Gross Profit','Gross Loss'].forEach(pick);
        return out;
      })()
    `);
    if (domResult && Object.keys(domResult).length > 0) {
      metrics = domResult;
      apiResult.source = 'dom_fallback';
    }
  }

  let canonicalOut, rawRemaining;
  if (canonical) {
    const c = canonicalizeMetrics(metrics);
    canonicalOut = c.canonical;
    rawRemaining = c.raw_remaining;
  }

  return {
    success: true,
    metric_count: Object.keys(metrics).length,
    source: apiResult?.source,
    strategy_name: apiResult?.strategy_name,
    strategy_id: apiResult?.strategy_id,
    metrics: canonical ? canonicalOut : metrics,
    metrics_raw: canonical ? rawRemaining : undefined,
    error: apiResult?.error,
  };
}

// Trade exit-type categorization (Pine signal text patterns).
// Order matters: more specific must come BEFORE more general (e.g. BE_AFTER_TP1
// before TP1, FULL_SL before TP). The first match wins.
//
// Patterns are derived from real APEX-style strategy comment formats observed
// in production, e.g.:
//   "Custom | Short Exit | Full SL @ +2% | -1R ($-47.37)"
//   "Custom | Short Exit | TP1 @ -4% | +1R ($+46.36) | Closed 50%"
//   "Custom | Short Exit | BE after TP1 @ -0.1% | +1.03R ($+47.52) | Closed"
//   "Custom | Short Exit | TP2 @ -10% | +2.5R ($+118.42)"
const EXIT_PATTERNS = [
  ['FULL_SL',       /full\s*sl|stop\s*loss|hit\s*sl/i],
  ['BE_AFTER_TP1',  /be\s*after\s*tp1|breakeven\s*after\s*tp1|moved\s*to\s*be/i],
  ['TP3',           /\btp3\b/i],
  ['TP2',           /\btp2\b/i],
  // Partial: TP1 explicitly marked partial OR with "Closed N%" / "Closed 50%" qualifier
  ['TP1_PARTIAL',   /\btp1\b.*\b(partial|closed\s*\d+\s*%|\d+\s*%\s*close)/i],
  ['TP1',           /\btp1\b/i],
  ['TRAILING',      /trailing|trail\s*stop/i],
  ['BE',            /\bbe\b|break[\s-]*even/i],
  ['TP',            /\btp\b|take[\s-]*profit/i],
];

export function classifyExitType(signalText) {
  const t = String(signalText || '');
  if (!t) return null;
  for (const [tag, re] of EXIT_PATTERNS) if (re.test(t)) return tag;
  return 'OTHER';
}

export async function getTrades({ max_trades, entity_id, deep = true } = {}) {
  const limit = Math.min(max_trades || 100, MAX_TRADES);
  const idArg = entity_id ? safeString(entity_id) : 'null';
  const trades = await evaluate(`
    (function() {
      try {
        ${UNWRAP_HELPER}
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        var targetId = ${idArg};
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (!s.metaInfo) continue;
          if (targetId) {
            var sId = (typeof s.id === 'function') ? s.id() : s.id;
            if (sId !== targetId) continue;
          } else {
            // Strategy detection: tem ordersData/reportData (NOT relying on is_price_study)
            if (!s.ordersData && !s.reportData) continue;
          }
          strat = s; break;
        }
        if (!strat) return { trades: [], source: 'internal_api', error: 'No strategy found on chart.' };

        var orders = null;
        try {
          if (strat.ordersData) {
            orders = typeof strat.ordersData === 'function' ? strat.ordersData() : strat.ordersData;
            orders = __unwrap(orders);
          }
        } catch(e) {}
        if (!Array.isArray(orders)) {
          if (Array.isArray(strat._orders)) orders = strat._orders;
          else {
            try {
              if (strat.tradesData) {
                orders = typeof strat.tradesData === 'function' ? strat.tradesData() : strat.tradesData;
                orders = __unwrap(orders);
              }
            } catch(e) {}
          }
        }
        if (!Array.isArray(orders)) return { trades: [], source: 'internal_api', error: 'ordersData() returned non-array.' };

        var deep = ${deep ? 'true' : 'false'};
        var result = [];
        for (var t = 0; t < Math.min(orders.length, ${limit}); t++) {
          var o = orders[t];
          if (typeof o !== 'object' || o === null) continue;
          var trade = {};
          for (var k in o) {
            if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
            var v = o[k];
            if (v === null || v === undefined || typeof v === 'function') continue;
            if (typeof v !== 'object') { trade[k] = v; continue; }
            if (!deep) continue;
            // Deep: pull scalar fields from one nesting level (catches signal/comment/text)
            var inner = __unwrap(v);
            if (typeof inner !== 'object' || inner === null) { trade[k] = inner; continue; }
            for (var kk in inner) {
              if (!Object.prototype.hasOwnProperty.call(inner, kk)) continue;
              var vv = inner[kk];
              if (vv === null || vv === undefined || typeof vv === 'function' || typeof vv === 'object') continue;
              trade[k + '.' + kk] = vv;
            }
          }
          result.push(trade);
        }
        return { trades: result, source: 'internal_api', total_orders: orders.length };
      } catch(e) { return { trades: [], source: 'internal_api', error: e.message }; }
    })()
  `);

  // Categorize by exit type using common signal field names
  const SIGNAL_KEYS = ['comment', 'signal', 'text', 'message', 'comment.text', 'signal.text', 'comment.value'];
  const byExitType = {};
  let totalExits = 0;
  for (const tr of (trades?.trades || [])) {
    let signal = null;
    for (const k of SIGNAL_KEYS) { if (tr[k]) { signal = tr[k]; break; } }
    const exit = classifyExitType(signal);
    if (exit) {
      tr.exit_type = exit;
      byExitType[exit] = (byExitType[exit] || 0) + 1;
      totalExits++;
    }
  }

  return {
    success: true,
    trade_count: trades?.trades?.length || 0,
    total_orders: trades?.total_orders,
    source: trades?.source,
    trades: trades?.trades || [],
    summary: { total_exits: totalExits, by_exit_type: byExitType },
    error: trades?.error,
  };
}

/**
 * Bulk export: OHLCV bars + every visible study series, aligned. One TV API call.
 * Uses chart.exportData() — much cheaper than per-bar valueAt() loops.
 */
export async function exportData({ include_studies = true, include_series = true, count } = {}) {
  const data = await evaluateAsync(`
    new Promise(function(resolve, reject) {
      try {
        var api = ${CHART_API};
        api.exportData({
          includeTime: true,
          includeSeries: ${include_series ? 'true' : 'false'},
          includeStudies: ${include_studies ? 'true' : 'false'},
        }).then(function(result) {
          resolve(result || {});
        }).catch(function(err) { reject(new Error(String(err && err.message || err))); });
      } catch(e) { reject(e); }
    })
  `);

  let bars = data?.data || [];
  if (count && bars.length > count) bars = bars.slice(-count);

  return {
    success: true,
    schema: data?.schema || null,
    bar_count: bars.length,
    series_columns: (data?.schema?.series || []).map(s => s.title || s),
    study_columns: (data?.schema?.studies || []).map(s => s.title || s),
    bars,
  };
}

export async function getEquity() {
  const equity = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          // Strategy detection: tem reportData/performance (overlay strategies têm is_price_study=true)
          if (s.metaInfo && (s.reportData || s.performance || s.ordersData)) { strat = s; break; }
        }
        if (!strat) return {data: [], source: 'internal_api', error: 'No strategy found on chart.'};
        var data = [];
        if (strat.equityData) {
          var eq = typeof strat.equityData === 'function' ? strat.equityData() : strat.equityData;
          if (eq && typeof eq.value === 'function') eq = eq.value();
          if (Array.isArray(eq)) data = eq;
        }
        if (data.length === 0 && strat.bars) {
          var bars = typeof strat.bars === 'function' ? strat.bars() : strat.bars;
          if (bars && typeof bars.lastIndex === 'function') {
            var end = bars.lastIndex(); var start = bars.firstIndex();
            for (var i = start; i <= end; i++) { var v = bars.valueAt(i); if (v) data.push({time: v[0], equity: v[1], drawdown: v[2] || null}); }
          }
        }
        if (data.length === 0) {
          var perfData = {};
          if (strat.performance) {
            var perf = strat.performance();
            if (perf && typeof perf.value === 'function') perf = perf.value();
            if (perf && typeof perf === 'object') { var pkeys = Object.keys(perf); for (var p = 0; p < pkeys.length; p++) { if (/equity|drawdown|profit|net/i.test(pkeys[p])) perfData[pkeys[p]] = perf[pkeys[p]]; } }
          }
          if (Object.keys(perfData).length > 0) return {data: [], equity_summary: perfData, source: 'internal_api', note: 'Full equity curve not available via API; equity summary metrics returned instead.'};
        }
        return {data: data, source: 'internal_api'};
      } catch(e) { return {data: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, data_points: equity?.data?.length || 0, source: equity?.source, data: equity?.data || [], equity_summary: equity?.equity_summary, note: equity?.note, error: equity?.error };
}

export async function getQuote({ symbol } = {}) {
  const data = await evaluate(`
    (function() {
      var api = ${CHART_API};
      var sym = ${safeString(symbol || '')};
      if (!sym) { try { sym = api.symbol(); } catch(e) {} }
      if (!sym) { try { sym = api.symbolExt().symbol; } catch(e) {} }
      var ext = {};
      try { ext = api.symbolExt() || {}; } catch(e) {}
      var bars = ${BARS_PATH};
      var quote = { symbol: sym };
      if (bars && typeof bars.lastIndex === 'function') {
        var last = bars.valueAt(bars.lastIndex());
        if (last) { quote.time = last[0]; quote.open = last[1]; quote.high = last[2]; quote.low = last[3]; quote.close = last[4]; quote.last = last[4]; quote.volume = last[5] || 0; }
      }
      try {
        var bidEl = document.querySelector('[class*="bid"] [class*="price"], [class*="dom-"] [class*="bid"]');
        var askEl = document.querySelector('[class*="ask"] [class*="price"], [class*="dom-"] [class*="ask"]');
        if (bidEl) quote.bid = parseFloat(bidEl.textContent.replace(/[^0-9.\\-]/g, ''));
        if (askEl) quote.ask = parseFloat(askEl.textContent.replace(/[^0-9.\\-]/g, ''));
      } catch(e) {}
      try {
        var hdr = document.querySelector('[class*="headerRow"] [class*="last-"]');
        if (hdr) { var hdrPrice = parseFloat(hdr.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(hdrPrice)) quote.header_price = hdrPrice; }
      } catch(e) {}
      if (ext.description) quote.description = ext.description;
      if (ext.exchange) quote.exchange = ext.exchange;
      if (ext.type) quote.type = ext.type;
      return quote;
    })()
  `);
  if (!data || (!data.last && !data.close)) throw new Error('Could not retrieve quote. The chart may still be loading.');
  return { success: true, ...data };
}

export async function getDepth() {
  const data = await evaluate(`
    (function() {
      var domPanel = document.querySelector('[class*="depth"]')
        || document.querySelector('[class*="orderBook"]')
        || document.querySelector('[class*="dom-"]')
        || document.querySelector('[class*="DOM"]')
        || document.querySelector('[data-name="dom"]');
      if (!domPanel) return { found: false, error: 'DOM / Depth of Market panel not found.' };
      var bids = [], asks = [];
      var rows = domPanel.querySelectorAll('[class*="row"], tr');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var priceEl = row.querySelector('[class*="price"]');
        var sizeEl = row.querySelector('[class*="size"], [class*="volume"], [class*="qty"]');
        if (!priceEl) continue;
        var price = parseFloat(priceEl.textContent.replace(/[^0-9.\\-]/g, ''));
        var size = sizeEl ? parseFloat(sizeEl.textContent.replace(/[^0-9.\\-]/g, '')) : 0;
        if (isNaN(price)) continue;
        var rowClass = row.className || '';
        var rowHTML = row.innerHTML || '';
        if (/bid|buy/i.test(rowClass) || /bid|buy/i.test(rowHTML)) bids.push({ price, size });
        else if (/ask|sell/i.test(rowClass) || /ask|sell/i.test(rowHTML)) asks.push({ price, size });
        else if (i < rows.length / 2) asks.push({ price, size });
        else bids.push({ price, size });
      }
      if (bids.length === 0 && asks.length === 0) {
        var cells = domPanel.querySelectorAll('[class*="cell"], td');
        var prices = [];
        cells.forEach(function(c) { var val = parseFloat(c.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(val) && val > 0) prices.push(val); });
        if (prices.length > 0) return { found: true, raw_values: prices.slice(0, 50), bids: [], asks: [], note: 'Could not classify bid/ask levels.' };
      }
      bids.sort(function(a, b) { return b.price - a.price; });
      asks.sort(function(a, b) { return a.price - b.price; });
      var spread = null;
      if (asks.length > 0 && bids.length > 0) spread = +(asks[0].price - bids[0].price).toFixed(6);
      return { found: true, bids: bids, asks: asks, spread: spread };
    })()
  `);

  if (!data || !data.found) throw new Error(data?.error || 'DOM panel not found.');
  return { success: true, bid_levels: data.bids?.length || 0, ask_levels: data.asks?.length || 0, spread: data.spread, bids: data.bids || [], asks: data.asks || [], raw_values: data.raw_values, note: data.note };
}

export async function getStudyValues() {
  const data = await evaluate(`
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          var values = {};
          try {
            var dwv = s.dataWindowView();
            if (dwv) {
              var items = dwv.items();
              if (items) {
                for (var i = 0; i < items.length; i++) {
                  var item = items[i];
                  if (item._value && item._value !== '∅' && item._title) values[item._title] = item._value;
                }
              }
            }
          } catch(e) {}
          if (Object.keys(values).length > 0) results.push({ name: name, values: values });
        } catch(e) {}
      }
      return results;
    })()
  `);
  return { success: true, study_count: data?.length || 0, studies: data || [] };
}

export async function getPineLines({ study_filter, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwglines', 'lines', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const hLevels = [];
    const seen = {};
    const allLines = [];
    for (const item of s.items) {
      const v = item.raw;
      const y1 = v.y1 != null ? Math.round(v.y1 * 100) / 100 : null;
      const y2 = v.y2 != null ? Math.round(v.y2 * 100) / 100 : null;
      if (verbose) allLines.push({ id: item.id, y1, y2, x1: v.x1, x2: v.x2, horizontal: v.y1 === v.y2, style: v.st, width: v.w, color: v.ci });
      if (y1 != null && v.y1 === v.y2 && !seen[y1]) { hLevels.push(y1); seen[y1] = true; }
    }
    hLevels.sort((a, b) => b - a);
    const result = { name: s.name, total_lines: s.count, horizontal_levels: hLevels };
    if (verbose) result.all_lines = allLines;
    return result;
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineLabels({ study_filter, max_labels, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwglabels', 'labels', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const limit = max_labels || 50;
  const studies = raw.map(s => {
    let labels = s.items.map(item => {
      const v = item.raw;
      const text = v.t || '';
      const price = v.y != null ? Math.round(v.y * 100) / 100 : null;
      if (verbose) return { id: item.id, text, price, x: v.x, yloc: v.yl, size: v.sz, textColor: v.tci, color: v.ci };
      return { text, price };
    }).filter(l => l.text || l.price != null);
    if (labels.length > limit) labels = labels.slice(-limit);
    return { name: s.name, total_labels: s.count, showing: labels.length, labels };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineTables({ study_filter } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwgtablecells', 'tableCells', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const tables = {};
    for (const item of s.items) {
      const v = item.raw;
      const tid = v.tid || 0;
      if (!tables[tid]) tables[tid] = {};
      if (!tables[tid][v.row]) tables[tid][v.row] = {};
      tables[tid][v.row][v.col] = v.t || '';
    }
    const tableList = Object.entries(tables).map(([tid, rows]) => {
      const rowNums = Object.keys(rows).map(Number).sort((a, b) => a - b);
      const formatted = rowNums.map(rn => {
        const cols = rows[rn];
        const colNums = Object.keys(cols).map(Number).sort((a, b) => a - b);
        return colNums.map(cn => cols[cn]).filter(Boolean).join(' | ');
      }).filter(Boolean);
      return { rows: formatted };
    });
    return { name: s.name, tables: tableList };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineBoxes({ study_filter, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwgboxes', 'boxes', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const zones = [];
    const seen = {};
    const allBoxes = [];
    for (const item of s.items) {
      const v = item.raw;
      const high = v.y1 != null && v.y2 != null ? Math.round(Math.max(v.y1, v.y2) * 100) / 100 : null;
      const low = v.y1 != null && v.y2 != null ? Math.round(Math.min(v.y1, v.y2) * 100) / 100 : null;
      if (verbose) allBoxes.push({ id: item.id, high, low, x1: v.x1, x2: v.x2, borderColor: v.c, bgColor: v.bc });
      if (high != null && low != null) { const key = high + ':' + low; if (!seen[key]) { zones.push({ high, low }); seen[key] = true; } }
    }
    zones.sort((a, b) => b.high - a.high);
    const result = { name: s.name, total_boxes: s.count, zones };
    if (verbose) result.all_boxes = allBoxes;
    return result;
  });
  return { success: true, study_count: studies.length, studies };
}
