/**
 * Unit tests for pure helpers in strategy_tester / data modules.
 * No TradingView runtime needed — runs in CI or offline.
 */
import { test, describe } from 'node:test';
import { strict as assert } from 'node:assert';

import { canonicalizeMetrics, classifyExitType } from '../src/core/data.js';

describe('canonicalizeMetrics', () => {
  test('maps localized "Net Profit" → net_profit', () => {
    const { canonical } = canonicalizeMetrics({ 'Net Profit': '+434.25' });
    assert.equal(canonical.net_profit, 434.25);
  });

  test('maps decimal pct to canonical schema', () => {
    const { canonical } = canonicalizeMetrics({
      netProfitPercent: 0.0434,
      percentProfitable: 0.4588,
      profitFactor: 1.077,
      totalTrades: 194,
    });
    assert.equal(canonical.net_profit_pct, 0.0434);
    assert.equal(canonical.win_rate_pct, 0.4588);
    assert.equal(canonical.profit_factor, 1.077);
    assert.equal(canonical.total_trades, 194);
  });

  test('parseMetricNumber strips currency / commas / parens', () => {
    const { canonical } = canonicalizeMetrics({
      'Max Drawdown': '$1,217.22',
      'Net profit (USD)': '(680.73)',
    });
    assert.equal(canonical.max_drawdown_abs, 1217.22);
    assert.equal(canonical.net_profit, 680.73);
  });

  test('passes through unknown keys to raw_remaining', () => {
    const { canonical, raw_remaining } = canonicalizeMetrics({
      netProfit: 100,
      someUnknownKey: 'whatever',
    });
    assert.equal(canonical.net_profit, 100);
    assert.equal(raw_remaining.someUnknownKey, 'whatever');
    assert.ok(!('netProfit' in raw_remaining));
  });

  test('handles empty input', () => {
    const { canonical, raw_remaining } = canonicalizeMetrics({});
    assert.equal(Object.keys(canonical).length, 0);
    assert.equal(Object.keys(raw_remaining).length, 0);
  });

  test('handles null / undefined gracefully', () => {
    const a = canonicalizeMetrics(null);
    const b = canonicalizeMetrics(undefined);
    assert.equal(Object.keys(a.canonical).length, 0);
    assert.equal(Object.keys(b.canonical).length, 0);
  });
});

describe('classifyExitType', () => {
  // Real APEX strategy comment patterns from PIUSDT.P backtest
  test('Full SL @ +2%', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | Full SL @ +2% | -1R ($-47.37)'),
      'FULL_SL'
    );
  });

  test('TP1 partial close', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | TP1 @ -4% | +1R ($+46.36) | Closed 50%'),
      'TP1_PARTIAL'
    );
  });

  test('TP1 (no partial qualifier)', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | TP1 @ -4% | +1R'),
      'TP1'
    );
  });

  test('TP2', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | TP2 @ -10% | +2.5R ($+118.42)'),
      'TP2'
    );
  });

  test('TP3', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | TP3 @ -15%'),
      'TP3'
    );
  });

  test('BE after TP1', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | BE after TP1 @ -0.1% | +1.03R'),
      'BE_AFTER_TP1'
    );
  });

  test('plain BE / break even', () => {
    assert.equal(classifyExitType('Custom | Long Exit | break even'), 'BE');
  });

  test('Trailing stop', () => {
    assert.equal(
      classifyExitType('Custom | Short Exit | Trailing stop hit'),
      'TRAILING'
    );
  });

  test('null / empty / undefined', () => {
    assert.equal(classifyExitType(null), null);
    assert.equal(classifyExitType(undefined), null);
    assert.equal(classifyExitType(''), null);
  });

  test('unknown signal text → OTHER', () => {
    assert.equal(classifyExitType('Some random text'), 'OTHER');
  });

  test('order-sensitive priority: BE_AFTER_TP1 wins over TP1', () => {
    // "BE after TP1" contains "TP1" — must classify as BE_AFTER_TP1, not TP1.
    const txt = 'Some BE after TP1 marker text';
    const result = classifyExitType(txt);
    assert.equal(result, 'BE_AFTER_TP1');
  });

  test('order-sensitive priority: FULL_SL wins over plain TP', () => {
    // "Full SL after TP1 hit" — must be FULL_SL, not TP1.
    const result = classifyExitType('Full SL after TP1 was hit');
    assert.equal(result, 'FULL_SL');
  });
});
