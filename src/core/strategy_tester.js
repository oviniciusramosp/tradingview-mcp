/**
 * Core strategy_tester logic — high-level Strategy Tester orchestration.
 *
 * Wraps the existing chart / data primitives with the missing pieces needed
 * for end-to-end backtest workflows:
 *  - Configure the active strategy + timeframe + backtest range in one call.
 *  - Resolve input labels (e.g. "TP1 Allocation %") to internal IDs.
 *  - Pull a normalized summary with canonical metric keys + signal-categorized
 *    trade breakdown.
 *  - Sweep across symbols × timeframes × parameter grids.
 *
 * Freshness (clicking the "Update report" banner and waiting for metrics to
 * stabilize) is delegated to ./freshness.js.
 */

import { evaluate, evaluateAsync, safeString } from '../connection.js';
import { waitForChartReady } from '../wait.js';
import { ensureReportFresh } from './freshness.js';

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';

// ---------- date-range presets ----------

const RANGE_PRESET_LABELS = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  '365d': 'Last 365 days',
  'ytd': 'Year to date',
  'all': 'Entire history',
  'from_chart': 'From the visible range',
};

// ---------- canonical metric mapping ----------

// Each canonical key maps to a list of TradingView "raw" keys / patterns we
// expect to see. We keep multiple aliases because TV uses different keys
// across locales, account currencies, and Strategy Tester versions.
const METRIC_ALIASES = {
  net_profit: [
    'netProfit', 'net_profit', 'Net Profit', 'Net profit', 'Net profit (USD)',
    'netProfitValue', 'NetProfit',
  ],
  net_profit_pct: [
    'netProfitPercent', 'Net Profit %', 'Net profit %', 'Net profit (%)',
    'netProfitPct',
  ],
  profit_factor: [
    'profitFactor', 'Profit Factor', 'profit_factor', 'ProfitFactor',
  ],
  win_rate_pct: [
    'percentProfitable', 'Percent Profitable', 'Percent profitable',
    'percent_profitable', 'winRatePercent', 'Win Rate %', 'winRate',
  ],
  max_drawdown_pct: [
    'maxDrawdownPercent', 'Max Drawdown %', 'Max drawdown %',
    'Max drawdown (%)', 'maxEquityDrawDownPercent', 'maxDrawDownPercent',
    'maxStrategyDrawDownPercent', 'maxStrategyDrawdownPercent',
  ],
  max_drawdown_abs: [
    'maxDrawdown', 'Max Drawdown', 'Max drawdown', 'Max drawdown (USD)',
    'maxEquityDrawDown', 'maxDrawDown',
    'maxStrategyDrawDown', 'maxStrategyDrawdown',
  ],
  // Add buy & hold and runup for completeness
  // (not in canonical schema but useful in raw)
  total_trades: [
    'totalTrades', 'Total Closed Trades', 'Total Trades', 'totalClosedTrades',
    'Total trades', 'numberOfTrades',
  ],
  sharpe: [
    'sharpeRatio', 'Sharpe Ratio', 'sharpe',
  ],
  sortino: [
    'sortinoRatio', 'Sortino Ratio', 'sortino',
  ],
  avg_trade_pct: [
    'avgTradePercent', 'Avg Trade %', 'Avg trade %', 'avgTrade',
    'avgTradePct',
  ],
  avg_winner_pct: [
    'avgWinningTradePercent', 'Avg Winning Trade %', 'Avg winning trade %',
    'avgWinTradePercent', 'avgWinTradePct',
  ],
  avg_loser_pct: [
    'avgLosingTradePercent', 'Avg Losing Trade %', 'Avg losing trade %',
    'avgLossTradePercent', 'avgLossTradePct',
  ],
  max_consecutive_losses: [
    'maxConsecutiveLosses', 'Max Consecutive Losses', 'Max consecutive losses',
    'maxConsecLosingStreak',
  ],
};

// Build a reverse lookup for fast O(1) membership on raw keys. Lowercase keys
// and strip whitespace so we are tolerant of formatting drift.
function _normalizeKey(k) {
  return String(k).trim().toLowerCase().replace(/\s+/g, ' ');
}

const RAW_TO_CANONICAL = (() => {
  const m = new Map();
  for (const [canonical, aliases] of Object.entries(METRIC_ALIASES)) {
    for (const a of aliases) m.set(_normalizeKey(a), canonical);
  }
  return m;
})();

// ---------- helpers ----------

/**
 * Find the active strategy DataSource (or one matching study_id) and return
 * an evaluate() expression that yields the source. Used to keep the JS short
 * and consistent across helpers.
 */
function _findStrategyJS(studyIdExpr /* string of JS expr or null */) {
  return `
    (function findStrategy() {
      var chart = ${CHART_API}._chartWidget;
      var sources = chart.model().model().dataSources();
      var match = null;
      for (var i = 0; i < sources.length; i++) {
        var s = sources[i];
        if (!s.metaInfo) continue;
        try {
          // Strategy detection: tem reportData/ordersData/performance.
          // is_price_study filter dropped — strategies podem ser overlay (price_study=true).
          if (!s.reportData && !s.ordersData && !s.performance) continue;
          var sId = (typeof s.id === 'function') ? s.id() : s.id;
          ${studyIdExpr ? `if (sId !== ${studyIdExpr}) continue;` : ''}
          match = s;
          break;
        } catch(e) {}
      }
      return match;
    })()
  `;
}

/** Recursively unwrap up to 3 levels of `.value()` from a TV reactive value. */
function _unwrapJS(varName) {
  return `
    (function unwrap(v) {
      for (var depth = 0; depth < 3; depth++) {
        if (v && typeof v === 'object' && typeof v.value === 'function') {
          try { v = v.value(); } catch(e) { break; }
        } else break;
      }
      return v;
    })(${varName})
  `;
}

/** Categorize an order/trade by its signal text, returning a coarse exit type. */
function _categorizeExit(text) {
  if (!text) return null;
  const s = String(text);
  if (/Full SL|Stop[- ]?Loss/i.test(s)) return 'Full SL';
  if (/TP1/i.test(s) && /BE/i.test(s)) return 'BE after TP1';
  if (/BE\b|Break[- ]?Even/i.test(s)) return 'Break Even';
  if (/Trailing/i.test(s)) return 'Trailing';
  if (/TP1\b/i.test(s)) return 'TP1';
  if (/TP2\b/i.test(s)) return 'TP2';
  if (/TP3\b/i.test(s)) return 'TP3';
  if (/Take[- ]?Profit|TP\b/i.test(s)) return 'TP';
  return null;
}

/** Map TradingView's raw metrics object → canonical schema + raw passthrough. */
function _normalizeMetrics(rawMetrics) {
  const canonical = {
    net_profit: null, net_profit_pct: null,
    profit_factor: null, win_rate_pct: null,
    max_drawdown_pct: null, max_drawdown_abs: null,
    total_trades: null,
    sharpe: null, sortino: null,
    avg_trade_pct: null, avg_winner_pct: null, avg_loser_pct: null,
    max_consecutive_losses: null,
  };
  if (!rawMetrics || typeof rawMetrics !== 'object') return { canonical, raw: {} };

  // Pre-flatten common nested shapes — TV often wraps values like { all: { value: N }, long: {...} }.
  const flatten = (val) => {
    if (val == null) return null;
    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') return val;
    if (typeof val === 'object') {
      if ('all' in val && val.all && typeof val.all === 'object') {
        const inner = val.all;
        if ('value' in inner) return inner.value;
        if ('pct' in inner) return inner.pct;
        return inner;
      }
      if ('value' in val) return val.value;
      if ('pct' in val) return val.pct;
    }
    return val;
  };

  const rawOut = {};
  for (const [k, v] of Object.entries(rawMetrics)) {
    const flat = flatten(v);
    rawOut[k] = flat;
    const canonicalKey = RAW_TO_CANONICAL.get(_normalizeKey(k));
    if (canonicalKey && canonical[canonicalKey] == null) canonical[canonicalKey] = flat;
  }

  return { canonical, raw: rawOut };
}

/** Sleep helper — used between sweep iterations and for tester refresh waits. */
function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------- DOM-based date-range picker ----------

/**
 * Click the date-range button inside the Strategy Tester ([data-name="backtesting"]).
 * Returns the bounding rect of the opened menu so we can find a child label inside.
 */
async function _openDateRangeMenu() {
  const opened = await evaluate(`
    (function() {
      // TV removed [data-name=backtesting] in newer versions — fall back to bottom area
      var panel = document.querySelector('[data-name="backtesting"]')
        || document.querySelector('[class*="strategyReport"]')
        || document.querySelector('[class*="layout__area--bottom"]');
      if (!panel) return { ok: false, error: 'Strategy Tester panel not found.' };
      var btns = panel.querySelectorAll('button, [role="button"]');
      var target = null;
      var rx = /\\w+\\s+\\d+,\\s*\\d{4}\\s*[—-]\\s*\\w+\\s+\\d+,\\s*\\d{4}/;
      for (var i = 0; i < btns.length; i++) {
        var t = (btns[i].textContent || '').trim();
        if (rx.test(t) && btns[i].offsetParent !== null) { target = btns[i]; break; }
      }
      if (!target) return { ok: false, error: 'Date-range button not found in panel.' };
      target.click();
      return { ok: true, button_text: (target.textContent || '').trim().substring(0, 60) };
    })()
  `);
  if (!opened || !opened.ok) throw new Error(opened?.error || 'Could not open date-range menu.');
  // Allow portal-rendered dropdown to mount.
  await _sleep(250);
}

/**
 * Find a menu item by its label text (leaf nodes only) and return its center
 * coordinates so the caller can dispatch a CDP mouse event (element.click()
 * is unreliable for portal menus).
 */
async function _findMenuItemCenter(label) {
  // Strategy: among ALL elements whose textContent equals the label, pick the
  // smallest-area visible one (the actual clickable cell, not a wrapper).
  const found = await evaluate(`
    (function() {
      var label = ${safeString(label)};
      var candidates = document.querySelectorAll('div, span, li, button, [role="menuitem"]');
      var hits = [];
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        var t = (el.textContent || '').trim();
        if (t !== label) continue;
        if (el.offsetParent === null) continue;
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        hits.push({ el: el, area: r.width * r.height, r: r });
      }
      if (hits.length === 0) return { ok: false };
      hits.sort(function(a, b) { return a.area - b.area; });
      var best = hits[0];
      return {
        ok: true,
        x: best.r.left + best.r.width / 2,
        y: best.r.top + best.r.height / 2,
        chosen_area: best.area,
        candidate_count: hits.length,
        viewport: { w: window.innerWidth, h: window.innerHeight }
      };
    })()
  `);
  return found && found.ok ? { x: found.x, y: found.y, _meta: found } : null;
}

/** Dispatch a real mouse click via CDP at viewport coords (works for portals). */
async function _cdpClickAt(x, y) {
  const { getClient } = await import('../connection.js');
  const client = await getClient();
  await client.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
  await client.Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await client.Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

/** Pick a preset by clicking its menu item via CDP coords. */
async function _selectRangePreset(label) {
  await _openDateRangeMenu();
  // Poll for the item — menu may animate in.
  let center = null;
  for (let i = 0; i < 10 && !center; i++) {
    center = await _findMenuItemCenter(label);
    if (!center) await _sleep(100);
  }
  if (!center) throw new Error(`Date-range preset "${label}" not found in menu.`);
  await _cdpClickAt(center.x, center.y);
  await _sleep(300);
}

/** Apply a custom {from, to} range via the "Custom date range…" picker. */
async function _selectCustomRange(from, to) {
  await _openDateRangeMenu();
  let center = null;
  for (let i = 0; i < 10 && !center; i++) {
    center = await _findMenuItemCenter('Custom date range…');
    if (!center) center = await _findMenuItemCenter('Custom date range...');
    if (!center) await _sleep(100);
  }
  if (!center) throw new Error('"Custom date range…" not found in menu.');
  await _cdpClickAt(center.x, center.y);
  await _sleep(400);
  // Fill the inputs — assume two date inputs in a dialog.
  await evaluate(`
    (function() {
      var inputs = document.querySelectorAll('input[type="text"], input[type="date"]');
      var dateInputs = [];
      for (var i = 0; i < inputs.length; i++) {
        var v = inputs[i].value || '';
        if (/\\d{4}/.test(v) || inputs[i].placeholder && /date|yyyy/i.test(inputs[i].placeholder)) {
          if (inputs[i].offsetParent !== null) dateInputs.push(inputs[i]);
        }
      }
      if (dateInputs.length >= 2) {
        function setVal(el, v) {
          var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        setVal(dateInputs[0], ${safeString(from)});
        setVal(dateInputs[1], ${safeString(to)});
      }
    })()
  `);
  // Click an "Apply"/"OK" button if present.
  await _sleep(150);
  await evaluate(`
    (function() {
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var t = (btns[i].textContent || '').trim();
        if (/^(Apply|OK|Save)$/i.test(t) && btns[i].offsetParent !== null) { btns[i].click(); return; }
      }
    })()
  `);
  await _sleep(300);
}

/** Apply either a preset or a {from, to} range. */
async function _applyRange(range) {
  if (!range) return null;
  if (typeof range === 'string') {
    const label = RANGE_PRESET_LABELS[range];
    if (!label) throw new Error(`Unknown range preset: ${range}. Valid: ${Object.keys(RANGE_PRESET_LABELS).join(', ')}`);
    await _selectRangePreset(label);
    return { type: 'preset', preset: range, label };
  }
  if (typeof range === 'object' && range.from && range.to) {
    await _selectCustomRange(range.from, range.to);
    return { type: 'custom', from: range.from, to: range.to };
  }
  throw new Error('range must be a preset string or { from, to } object.');
}

// ---------- input introspection ----------

/** Read inputs introspection (zip metaInfo().inputs with getInputValues()). */
async function _readInputsRaw(entity_id) {
  const data = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var current = [];
      try { current = study.getInputValues() || []; } catch(e) {}
      var meta = null;
      try { meta = study.metaInfo(); } catch(e) {}
      var metaInputs = (meta && meta.inputs) ? meta.inputs : [];
      // Build current map by id for fast lookup.
      var cmap = {};
      for (var i = 0; i < current.length; i++) {
        if (current[i] && current[i].id != null) cmap[current[i].id] = current[i].value;
      }
      var inputs = [];
      for (var j = 0; j < metaInputs.length; j++) {
        var mi = metaInputs[j];
        if (!mi) continue;
        var entry = {
          id: mi.id,
          name: mi.name || mi.title || mi.id,
          type: mi.type || null,
          current: cmap.hasOwnProperty(mi.id) ? cmap[mi.id] : (mi.defval != null ? mi.defval : null),
        };
        if (mi.options) entry.options = mi.options;
        if (mi.min != null) entry.min = mi.min;
        if (mi.max != null) entry.max = mi.max;
        if (mi.step != null) entry.step = mi.step;
        inputs.push(entry);
      }
      // If metaInfo had no inputs (rare), fall back to getInputValues alone.
      if (inputs.length === 0 && current.length > 0) {
        for (var k = 0; k < current.length; k++) {
          var c = current[k];
          inputs.push({ id: c.id, name: c.id, type: null, current: c.value });
        }
      }
      return { inputs: inputs };
    })()
  `);
  if (data && data.error) throw new Error(data.error);
  return data?.inputs || [];
}

/**
 * Scrape the Strategy Tester panel innerText for metrics. The panel shows the
 * canonical user-visible values computed over the full configured backtest
 * range — these are what the user sees and trusts. Returns null if panel not
 * found.
 *
 * Layout pattern (TV 3.x):
 *   Strategy Report
 *   <Strategy Name>
 *   <Date Range>
 *   Metrics | List of trades | More
 *   <metric label>\n<value>\n<unit?>\n<percent?>
 *
 * We extract by label-then-next-line scan and parse number/% from values.
 */
async function _scrapePanelMetrics() {
  const data = await evaluate(`
    (function() {
      var panel = document.querySelector('[data-name="backtesting"]')
        || document.querySelector('[class*="strategyReport"]')
        || document.querySelector('[class*="layout__area--bottom"]');
      if (!panel) return null;
      var text = panel.innerText || '';
      if (!/Strategy Report/.test(text)) return null;
      var lines = text.split('\\n').map(function(s) { return s.trim(); });
      // Strip blanks but keep order
      var clean = [];
      for (var i = 0; i < lines.length; i++) if (lines[i]) clean.push(lines[i]);
      function findAfter(label) {
        for (var i = 0; i < clean.length; i++) {
          if (clean[i] === label) {
            // Return up to 4 next lines (value, unit, percent, etc.)
            return clean.slice(i + 1, i + 5);
          }
        }
        return null;
      }
      // Date range comes RIGHT after strategy name (line 2 typically)
      var dateRange = null;
      var rx = /\\w+\\s+\\d+,\\s*\\d{4}\\s*[—-]\\s*\\w+\\s+\\d+,\\s*\\d{4}/;
      for (var li = 0; li < Math.min(clean.length, 6); li++) {
        if (rx.test(clean[li])) { dateRange = clean[li]; break; }
      }
      var stratName = clean[1] && clean[1] !== 'Strategy Report' ? clean[1] : null;
      return {
        strategy_name: stratName,
        date_range: dateRange,
        total_pnl: findAfter('Total P&L'),
        total_trades: findAfter('Total trades') || findAfter('Total Trades'),
        profitable: findAfter('Profitable trades') || findAfter('Win Rate'),
        profit_factor: findAfter('Profit factor') || findAfter('Profit Factor'),
        max_dd: findAfter('Max equity drawdown') || findAfter('Max Drawdown'),
      };
    })()
  `);
  if (!data) return null;

  const parseNumLike = (s) => {
    if (typeof s !== 'string') return null;
    // Strip currency symbols, commas, plus/minus, etc.
    let cleaned = s.replace(/[\s,$€¥£]/g, '').replace(/USDT|USD|EUR|GBP|JPY/gi, '');
    cleaned = cleaned.replace(/[+]/g, '');
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : null;
  };
  const isPct = (s) => typeof s === 'string' && /%$/.test(s.trim());
  const stripPct = (s) => parseFloat(String(s).replace('%', '').trim());

  const out = { raw: data, date_range: data.date_range, strategy_name: data.strategy_name };

  // Total P&L: ["+434.25", "USDT", "+4.34%"] OR ["+434.25 USDT", "+4.34%"]
  if (Array.isArray(data.total_pnl) && data.total_pnl.length > 0) {
    const flat = data.total_pnl.join(' ');
    const numMatch = flat.match(/[+\-]?[\d,]+\.?\d*/);
    if (numMatch) out.net_profit = parseNumLike(numMatch[0]);
    const pctMatch = flat.match(/([+\-]?\d+\.?\d*)%/);
    if (pctMatch) out.net_profit_pct = parseFloat(pctMatch[1]) / 100;
  }

  // Total trades: ["194"]
  if (Array.isArray(data.total_trades) && data.total_trades.length > 0) {
    const t = parseNumLike(data.total_trades[0]);
    if (t != null) out.total_trades = Math.round(t);
  }

  // Profitable trades: ["45.88%", "89/194"]
  if (Array.isArray(data.profitable) && data.profitable.length > 0) {
    for (const s of data.profitable) {
      if (isPct(s)) { out.win_rate_pct = stripPct(s) / 100; break; }
    }
  }

  // Profit factor: ["1.077"]
  if (Array.isArray(data.profit_factor) && data.profit_factor.length > 0) {
    const v = parseNumLike(data.profit_factor[0]);
    if (v != null) out.profit_factor = v;
  }

  // Max DD: ["1,217.22", "USDT", "10.52%"]
  if (Array.isArray(data.max_dd) && data.max_dd.length > 0) {
    const flat = data.max_dd.join(' ');
    const numMatch = flat.match(/[\d,]+\.?\d*/);
    if (numMatch) out.max_drawdown_abs = parseNumLike(numMatch[0]);
    const pctMatch = flat.match(/(\d+\.?\d*)%/);
    if (pctMatch) out.max_drawdown_pct = parseFloat(pctMatch[1]) / 100;
  }

  return out;
}

// ---------- public API ----------

/** Set a strategy as active (visible) and hide all OTHER strategies. */
export async function setActive({ study_id }) {
  if (!study_id) throw new Error('study_id is required.');
  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var widget = chart._chartWidget;
      var sources = widget.model().model().dataSources();
      var hidden = [];
      var found = false;
      for (var i = 0; i < sources.length; i++) {
        var s = sources[i];
        if (!s.metaInfo) continue;
        try {
          // Strategy detection — has at least one of reportData/ordersData/performance
          if (!s.reportData && !s.ordersData && !s.performance) continue;
          var sId = (typeof s.id === 'function') ? s.id() : s.id;
          if (sId === ${safeString(study_id)}) {
            found = true;
            try { chart.getStudyById(sId).setVisible(true); } catch(e) {}
          } else {
            try { chart.getStudyById(sId).setVisible(false); hidden.push(sId); } catch(e) {}
          }
        } catch(e) {}
      }
      return { found: found, hidden: hidden };
    })()
  `);
  if (!result.found) throw new Error(`Strategy with study_id "${study_id}" not found among data sources with reportData/ordersData/performance.`);
  // Give the tester a beat to refresh, then nudge update banner if shown.
  await _sleep(800);
  let recalculated = false;
  try {
    const r = await ensureReportFresh({ timeoutMs: 5000 });
    recalculated = !!r?.recalculated;
  } catch {}
  return { success: true, study_id, hidden: result.hidden, recalculated };
}

/** Set the Strategy Tester backtest range (preset or custom). */
export async function setBacktestRange({ preset, from, to }) {
  let applied = null;
  if (preset) {
    applied = await _applyRange(preset);
  } else if (from && to) {
    applied = await _applyRange({ from, to });
  } else {
    throw new Error('Provide either preset (e.g. "365d") or both from and to.');
  }
  let recalculated = false;
  try {
    const r = await ensureReportFresh({ timeoutMs: 10000 });
    recalculated = !!r?.recalculated;
  } catch {}
  return { success: true, range_applied: applied, recalculated };
}

/** One-shot: set strategy + timeframe + backtest range. */
export async function configure({ study_id, timeframe, range }) {
  const applied = { study_id: null, timeframe: null, range: null };

  if (study_id) {
    const r = await setActive({ study_id });
    applied.study_id = study_id;
    // setActive already calls ensureReportFresh; we'll consolidate freshness at end.
    void r;
  }

  if (timeframe) {
    await evaluate(`
      (function() {
        var chart = ${CHART_API};
        chart.setResolution(${safeString(timeframe)}, {});
      })()
    `);
    applied.timeframe = timeframe;
    await waitForChartReady(null, timeframe).catch(() => false);
  }

  if (range) {
    applied.range = await _applyRange(range);
  }

  let recalculated = false;
  try {
    const r = await ensureReportFresh({ timeoutMs: 12000 });
    recalculated = !!r?.recalculated;
  } catch {}

  return { success: true, applied, recalculated };
}

/** Apply inputs by ID or label, returning the resolved map. */
export async function setInputs({ entity_id, inputs }) {
  if (!entity_id) throw new Error('entity_id is required.');
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
    throw new Error('inputs must be a non-empty object keyed by id or label.');
  }

  const meta = await _readInputsRaw(entity_id);
  // Build a label → id resolver. Match name (case-insensitive trimmed) and id.
  const idSet = new Set(meta.map(m => String(m.id)));
  const nameToId = new Map();
  for (const m of meta) {
    if (m.name) nameToId.set(_normalizeKey(m.name), m.id);
  }

  const resolved = {};
  const unresolved = [];
  for (const [k, v] of Object.entries(inputs)) {
    if (idSet.has(String(k))) {
      resolved[k] = v;
      continue;
    }
    const mappedId = nameToId.get(_normalizeKey(k));
    if (mappedId != null) {
      resolved[mappedId] = v;
    } else {
      unresolved.push(k);
    }
  }

  if (Object.keys(resolved).length === 0) {
    return { success: false, entity_id, applied: {}, unresolved, recalculated: false, error: 'No inputs could be resolved.' };
  }

  const overridesJson = JSON.stringify(resolved);
  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var current = study.getInputValues();
      var overrides = ${overridesJson};
      var updated = {};
      for (var i = 0; i < current.length; i++) {
        if (overrides.hasOwnProperty(current[i].id)) {
          current[i].value = overrides[current[i].id];
          updated[current[i].id] = overrides[current[i].id];
        }
      }
      study.setInputValues(current);
      return { updated: updated };
    })()
  `);
  if (result && result.error) throw new Error(result.error);

  let recalculated = false;
  try {
    const r = await ensureReportFresh({ timeoutMs: 12000 });
    recalculated = !!r?.recalculated;
  } catch {}

  return { success: true, entity_id, applied: result.updated || {}, unresolved, recalculated };
}

/** Introspect strategy inputs (id, name, type, options/min/max/step, current). */
export async function getInputs({ entity_id }) {
  if (!entity_id) throw new Error('entity_id is required.');
  const inputs = await _readInputsRaw(entity_id);
  return { success: true, entity_id, inputs };
}

/**
 * Pull strategy summary: canonical metrics + raw passthrough + signal-categorized
 * trade breakdown. Auto-detects entity_id if omitted (first is_price_study=false).
 */
export async function getSummary({ entity_id, include_trades = true } = {}) {
  // Defensive freshness pass.
  try { await ensureReportFresh({ timeoutMs: 8000 }); } catch {}

  const findExpr = entity_id ? safeString(entity_id) : null;
  const data = await evaluate(`
    (function() {
      var strat = ${_findStrategyJS(findExpr)};
      if (!strat) return { error: 'No strategy found on chart.' };
      var entity_id = strat.id;
      // reportData first, then performance fallback.
      var rd = null;
      try { rd = (typeof strat.reportData === 'function') ? strat.reportData() : strat.reportData; } catch(e) {}
      rd = ${_unwrapJS('rd')};
      if (!rd || typeof rd !== 'object') {
        try { rd = (typeof strat.performance === 'function') ? strat.performance() : strat.performance; } catch(e) {}
        rd = ${_unwrapJS('rd')};
      }
      // TradingView's reportData has performance (top-level: sharpe, sortino,
      // maxStrategyDrawDown, ...) AND performance.all (per-side: netProfit,
      // profitFactor, percentProfitable, totalTrades). We flatten both into the
      // same metrics dict, prefixing per-side ones with "long_"/"short_" only
      // when they conflict with .all keys.
      var metrics = {};
      function _flatten(obj, prefix) {
        if (!obj || typeof obj !== 'object') return;
        for (var kk in obj) {
          if (!Object.prototype.hasOwnProperty.call(obj, kk)) continue;
          var vv = obj[kk];
          if (vv === null || vv === undefined || typeof vv === 'function') continue;
          if (typeof vv !== 'object') {
            metrics[prefix + kk] = vv;
          }
        }
      }
      var perfTop = rd && rd.performance && typeof rd.performance === 'object' ? rd.performance : rd;
      if (perfTop && typeof perfTop === 'object') {
        // Top-level scalars (sharpeRatio, sortinoRatio, maxStrategyDrawDown*, etc.)
        _flatten(perfTop, '');
        // 'all' bucket scalars (netProfit, profitFactor, percentProfitable, totalTrades, ...)
        if (perfTop.all && typeof perfTop.all === 'object') _flatten(perfTop.all, '');
        // Per-side breakdowns prefixed
        if (perfTop.long && typeof perfTop.long === 'object') _flatten(perfTop.long, 'long_');
        if (perfTop.short && typeof perfTop.short === 'object') _flatten(perfTop.short, 'short_');
      }
      // Also surface settings.dateRange.backtest so caller knows what range was used
      if (rd && rd.settings && rd.settings.dateRange && rd.settings.dateRange.backtest) {
        metrics._backtest_from_ms = rd.settings.dateRange.backtest.from;
        metrics._backtest_to_ms = rd.settings.dateRange.backtest.to;
      }
      if (rd && rd.currency) metrics._currency = rd.currency;
      if (Array.isArray(rd && rd.trades)) metrics._trade_count_from_report = rd.trades.length;
      // Pull orders for breakdown.
      var orders = null;
      try { orders = (typeof strat.ordersData === 'function') ? strat.ordersData() : strat.ordersData; } catch(e) {}
      orders = ${_unwrapJS('orders')};
      var ordersOut = [];
      if (Array.isArray(orders)) {
        for (var oi = 0; oi < orders.length; oi++) {
          var o = orders[oi];
          if (!o || typeof o !== 'object') continue;
          var trade = {};
          var okeys = Object.keys(o);
          for (var ki = 0; ki < okeys.length; ki++) {
            var ov = o[okeys[ki]];
            if (ov === null || ov === undefined || typeof ov === 'function') continue;
            if (typeof ov === 'object') {
              // Pull comment / signal / text strings 1 level deep.
              try {
                var sub = ['comment', 'signal', 'text'];
                for (var si = 0; si < sub.length; si++) {
                  if (typeof ov[sub[si]] === 'string') trade[okeys[ki] + '_' + sub[si]] = ov[sub[si]];
                }
              } catch(e) {}
              continue;
            }
            trade[okeys[ki]] = ov;
          }
          ordersOut.push(trade);
        }
      }
      return { entity_id: entity_id, metrics: metrics, orders: ordersOut };
    })()
  `);

  if (data && data.error) throw new Error(data.error);

  // The TV strategy engine stores `_reportData` over a lazy-loaded subset of
  // bars. The Strategy Tester PANEL however displays the metrics computed over
  // the full configured backtest range — this is the user-visible truth.
  // We scrape the panel text and OVERRIDE engine values when both are present.
  const panelMetrics = await _scrapePanelMetrics();

  const { canonical, raw } = _normalizeMetrics(data.metrics || {});

  // Merge: panel beats engine when present.
  if (panelMetrics) {
    if (panelMetrics.total_trades != null) canonical.total_trades = panelMetrics.total_trades;
    if (panelMetrics.win_rate_pct != null) canonical.win_rate_pct = panelMetrics.win_rate_pct;
    if (panelMetrics.profit_factor != null) canonical.profit_factor = panelMetrics.profit_factor;
    if (panelMetrics.net_profit != null) canonical.net_profit = panelMetrics.net_profit;
    if (panelMetrics.net_profit_pct != null) canonical.net_profit_pct = panelMetrics.net_profit_pct;
    if (panelMetrics.max_drawdown_abs != null) canonical.max_drawdown_abs = panelMetrics.max_drawdown_abs;
    if (panelMetrics.max_drawdown_pct != null) canonical.max_drawdown_pct = panelMetrics.max_drawdown_pct;
    raw._panel = panelMetrics.raw;
    raw._date_range = panelMetrics.date_range;
    raw._strategy_name = panelMetrics.strategy_name;
  }

  const orders = data.orders || [];

  // Categorize trades by exit type (best-effort).
  const byExitType = {};
  let totalExits = 0;
  for (const o of orders) {
    const text =
      o.signal || o.comment || o.text ||
      o.signal_signal || o.signal_text || o.comment_text ||
      o.tradeNumber_comment || o.exit_signal || null;
    const cat = _categorizeExit(text);
    if (cat) {
      byExitType[cat] = (byExitType[cat] || 0) + 1;
      totalExits++;
    } else if (text) {
      // unknown category but signal text present
      byExitType['Other'] = (byExitType['Other'] || 0) + 1;
      totalExits++;
    }
  }

  // Unique entries: count distinct entry_index / entryBar / tradeNumber values
  // (each TP1 partial often shares the parent entry, so this collapses dupes).
  const entryKeySet = new Set();
  for (const o of orders) {
    const k =
      o.entry_index ?? o.entryBar ?? o.tradeNumber ?? o.entryNumber ??
      o.entry_id ?? o.entryId ?? null;
    if (k != null) entryKeySet.add(String(k));
  }
  const uniqueEntries = entryKeySet.size > 0 ? entryKeySet.size : null;

  const breakdownByExit = Object.keys(byExitType).length > 0 ? byExitType : null;

  // total_exits / unique_entries fall back into canonical for convenience.
  canonical.total_exits = totalExits || null;
  canonical.unique_entries = uniqueEntries;

  const out = {
    success: true,
    entity_id: data.entity_id || entity_id || null,
    metrics: canonical,
    metrics_raw: raw,
    breakdown: {
      by_exit_type: breakdownByExit,
      total_exits: totalExits || null,
      unique_entries: uniqueEntries,
    },
    recalculated: false, // ensureReportFresh outcome not surfaced here (defensive only)
  };

  if (include_trades === false) {
    delete out.breakdown.by_exit_type; // keep totals only when trades excluded
  }

  return out;
}

/**
 * Export trades. format="json" returns ALL trades + categorized breakdown.
 * format="xlsx" triggers TradingView's "Download data as XLSX" via DOM.
 */
export async function exportTrades({ entity_id, format = 'json' } = {}) {
  if (format === 'xlsx') {
    const triggered = await evaluate(`
      (function() {
        // Find the strategy header dropdown — typically a button next to the
        // strategy name inside the Strategy Tester panel.
        var panel = document.querySelector('[data-name="backtesting"]');
        if (!panel) return { ok: false, error: 'Strategy Tester panel not found.' };
        // Try to find any "more"/menu button.
        var menuBtns = panel.querySelectorAll('[data-name="legend-buttons-more"], [class*="more"], button[aria-label*="more"], button[aria-label*="More"]');
        var clicked = false;
        for (var i = 0; i < menuBtns.length; i++) {
          if (menuBtns[i].offsetParent !== null) { menuBtns[i].click(); clicked = true; break; }
        }
        if (!clicked) {
          // Fallback: any visible button with a chevron-like svg in the panel header.
          var allBtns = panel.querySelectorAll('button');
          for (var j = 0; j < allBtns.length; j++) {
            var t = (allBtns[j].getAttribute('aria-label') || '').toLowerCase();
            if (/menu|more|options/.test(t) && allBtns[j].offsetParent !== null) { allBtns[j].click(); clicked = true; break; }
          }
        }
        return { ok: clicked };
      })()
    `);
    if (!triggered || !triggered.ok) {
      throw new Error(triggered?.error || 'Could not open strategy export menu.');
    }
    await _sleep(250);
    // Click the "Download data as XLSX" item in the portal.
    let center = null;
    for (let i = 0; i < 12 && !center; i++) {
      center = await _findMenuItemCenter('Download data as XLSX');
      if (!center) center = await _findMenuItemCenter('Download as XLSX');
      if (!center) await _sleep(120);
    }
    if (!center) throw new Error('"Download data as XLSX" menu item not found.');
    await _cdpClickAt(center.x, center.y);
    await _sleep(200);
    return {
      success: true,
      download_triggered: true,
      expected_path_pattern: '~/Downloads/*.xlsx',
    };
  }

  // json — pull ALL trades (uncapped) with deep serialization.
  const findExpr = entity_id ? safeString(entity_id) : null;
  const data = await evaluate(`
    (function() {
      var strat = ${_findStrategyJS(findExpr)};
      if (!strat) return { error: 'No strategy found on chart.' };
      var orders = null;
      try { orders = (typeof strat.ordersData === 'function') ? strat.ordersData() : strat.ordersData; } catch(e) {}
      orders = ${_unwrapJS('orders')};
      if (!Array.isArray(orders)) return { error: 'ordersData() returned non-array.' };
      var out = [];
      for (var oi = 0; oi < orders.length; oi++) {
        var o = orders[oi];
        if (!o || typeof o !== 'object') continue;
        var trade = {};
        var okeys = Object.keys(o);
        for (var ki = 0; ki < okeys.length; ki++) {
          var ov = o[okeys[ki]];
          if (ov === null || ov === undefined || typeof ov === 'function') continue;
          if (typeof ov === 'object') {
            var sub = ['comment', 'signal', 'text'];
            for (var si = 0; si < sub.length; si++) {
              if (typeof ov[sub[si]] === 'string') trade[okeys[ki] + '_' + sub[si]] = ov[sub[si]];
            }
            continue;
          }
          trade[okeys[ki]] = ov;
        }
        out.push(trade);
      }
      return { entity_id: strat.id, trades: out };
    })()
  `);
  if (data && data.error) throw new Error(data.error);

  const trades = data.trades || [];
  const byExitType = {};
  const entryKeySet = new Set();
  for (const t of trades) {
    const text =
      t.signal || t.comment || t.text ||
      t.signal_signal || t.signal_text || t.comment_text || null;
    const cat = _categorizeExit(text);
    t.exit_type = cat;
    if (cat) byExitType[cat] = (byExitType[cat] || 0) + 1;
    else if (text) byExitType['Other'] = (byExitType['Other'] || 0) + 1;
    const k = t.entry_index ?? t.entryBar ?? t.tradeNumber ?? t.entryNumber ?? null;
    if (k != null) entryKeySet.add(String(k));
  }

  return {
    success: true,
    entity_id: data.entity_id || entity_id || null,
    trades,
    summary: {
      total_exits: trades.length,
      by_exit_type: Object.keys(byExitType).length > 0 ? byExitType : null,
      unique_entries: entryKeySet.size > 0 ? entryKeySet.size : null,
    },
  };
}

/**
 * Sweep across symbols × timeframes × param_grid for a given strategy.
 * Replaces the broken batch_run for strategy-result aggregation.
 *
 * param_grid is an object whose values are arrays — we cartesian over them.
 * E.g. { tp1_pct: [0.5, 1.0], sl_pct: [1.0, 1.5] } → 4 combos.
 */
export async function sweep({
  symbols,
  timeframes,
  param_grid,
  study_id,
  on_each,
} = {}) {
  if (!study_id) throw new Error('study_id is required.');
  const symbolList = (Array.isArray(symbols) && symbols.length > 0) ? symbols : [null];
  const tfList = (Array.isArray(timeframes) && timeframes.length > 0) ? timeframes : [null];

  // Cartesian product of param_grid values.
  const paramKeys = param_grid && typeof param_grid === 'object' ? Object.keys(param_grid) : [];
  const paramValues = paramKeys.map(k => Array.isArray(param_grid[k]) ? param_grid[k] : [param_grid[k]]);
  const cartesianParams = paramKeys.length === 0
    ? [{}]
    : paramValues.reduce((acc, vals, i) => {
        const out = [];
        for (const a of acc) for (const v of vals) out.push({ ...a, [paramKeys[i]]: v });
        return out;
      }, [{}]);

  const includeBreakdown = Array.isArray(on_each) && on_each.includes('breakdown');
  const results = [];

  // Make the target strategy active up-front.
  try { await setActive({ study_id }); } catch (e) { /* tolerate if it's already active */ }

  for (const symbol of symbolList) {
    if (symbol) {
      await evaluateAsync(`
        (function() {
          var chart = ${CHART_API};
          return new Promise(function(resolve) {
            chart.setSymbol(${safeString(symbol)}, {});
            setTimeout(resolve, 400);
          });
        })()
      `);
      await waitForChartReady(symbol).catch(() => false);
    }
    for (const tf of tfList) {
      if (tf) {
        await evaluate(`
          (function() {
            var chart = ${CHART_API};
            chart.setResolution(${safeString(tf)}, {});
          })()
        `);
        await waitForChartReady(null, tf).catch(() => false);
      }
      for (const params of cartesianParams) {
        if (Object.keys(params).length > 0) {
          try { await setInputs({ entity_id: study_id, inputs: params }); }
          catch (e) {
            results.push({ symbol, timeframe: tf, params, error: e.message });
            continue;
          }
        }
        try { await ensureReportFresh({ timeoutMs: 12000 }); } catch {}
        let entry;
        try {
          const summary = await getSummary({ entity_id: study_id, include_trades: includeBreakdown });
          entry = {
            symbol,
            timeframe: tf,
            params,
            metrics: summary.metrics,
          };
          if (includeBreakdown) entry.breakdown = summary.breakdown;
        } catch (e) {
          entry = { symbol, timeframe: tf, params, error: e.message };
        }
        results.push(entry);
        // Tiny pacing pause between iterations.
        await _sleep(150);
      }
    }
  }

  // Top 5 by net_profit_pct (desc), filtering out errored runs.
  const top = results
    .filter(r => !r.error && r.metrics && r.metrics.net_profit_pct != null)
    .sort((a, b) => Number(b.metrics.net_profit_pct) - Number(a.metrics.net_profit_pct))
    .slice(0, 5);

  return { success: true, total: results.length, results, top };
}
