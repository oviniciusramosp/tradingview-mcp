/**
 * Strategy Tester freshness helpers.
 *
 * The Strategy Tester does NOT auto-recompute when you mutate inputs, switch symbols,
 * or change timeframes. Instead a banner "The report is outdated → Update report" appears.
 * If unclicked, the panel keeps showing stale data — leading to silent data-integrity bugs.
 *
 * Callers MUST run ensureReportFresh() after any mutation that affects the active strategy.
 * Most strategy_tester_* and chart_* mutation tools call this internally.
 */
import { evaluate } from '../connection.js';

const POLL_INTERVAL_MS = 250;
const DEFAULT_TIMEOUT_MS = 10000;
const STABLE_STREAK = 3; // metrics must be unchanged across this many consecutive polls

/**
 * Returns true if an "Update report" banner button is currently in the DOM.
 */
export async function isReportOutdated() {
  return await evaluate(`
    (function() {
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var t = (btns[i].innerText || btns[i].textContent || '').trim();
        if (t === 'Update report' || t === 'Update Report') return true;
      }
      return false;
    })()
  `);
}

/**
 * If the banner is present, click it. Returns true if clicked, false if no banner.
 */
export async function clickUpdateReportIfPresent() {
  return await evaluate(`
    (function() {
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var t = (btns[i].innerText || btns[i].textContent || '').trim();
        if (t === 'Update report' || t === 'Update Report') {
          btns[i].click();
          return true;
        }
      }
      return false;
    })()
  `);
}

/**
 * Read the current strategy panel metric snapshot — used to detect when recomputation finishes.
 * Returns a string fingerprint (concat of key metric values). null if panel not present.
 */
async function readMetricFingerprint() {
  return await evaluate(`
    (function() {
      var panel = document.querySelector('[data-name="backtesting"]') || document.querySelector('[class*="strategyReport"]');
      if (!panel) return null;
      var lines = (panel.innerText || '').split('\\n').map(function(s){return s.trim();}).filter(Boolean);
      // Use a stable subset: total trades, total p&l, profit factor, max DD
      function val(k) { var i = lines.findIndex(function(x){return x === k;}); return i >= 0 ? lines[i+1] : ''; }
      return [
        val('Total P&L'), val('Total trades'), val('Profitable trades'),
        val('Profit factor'), val('Max equity drawdown'), val('Net Profit'),
        val('Total Trades'), val('Win Rate')
      ].join('|');
    })()
  `);
}

/**
 * Poll until the metric fingerprint stops changing, OR timeout.
 * Returns { stable: bool, took_ms: number, samples: number }.
 */
export async function waitForReportStable({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const start = Date.now();
  let lastFp = await readMetricFingerprint();
  let streak = 0;
  let samples = 1;
  while (Date.now() - start < timeoutMs) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    samples++;
    const fp = await readMetricFingerprint();
    if (fp === lastFp && fp !== null) {
      streak++;
      if (streak >= STABLE_STREAK) {
        return { stable: true, took_ms: Date.now() - start, samples };
      }
    } else {
      streak = 0;
      lastFp = fp;
    }
  }
  return { stable: false, took_ms: Date.now() - start, samples };
}

/**
 * Defensive recalc helper: detect outdated banner, click it if present, wait for metrics
 * to stabilize. Should be called after any mutation that affects the active strategy.
 *
 * Returns { recalculated: bool, took_ms: number, stable: bool }.
 *  - recalculated=true: banner was present and was clicked
 *  - recalculated=false: panel was already fresh (no action needed)
 *  - stable=false: poll timed out before fingerprint stabilized (panel may still be updating)
 */
export async function ensureReportFresh({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const start = Date.now();
  const wasOutdated = await isReportOutdated();
  if (wasOutdated) {
    await clickUpdateReportIfPresent();
    // Give the click a moment to register before sampling
    await new Promise(r => setTimeout(r, 300));
  }
  const stableResult = await waitForReportStable({ timeoutMs });
  return {
    recalculated: wasOutdated,
    took_ms: Date.now() - start,
    stable: stableResult.stable,
    samples: stableResult.samples,
  };
}
