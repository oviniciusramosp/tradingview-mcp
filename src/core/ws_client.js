// High-level TradingView WebSocket client.
//
// Connects to `wss://data.tradingview.com/socket.io/websocket?from=chart&type=chart`
// and exposes:
//
//   - getOHLCV({ symbol, timeframe, count, from, to })
//       Bulk OHLCV pull without needing the chart open.
//
//   - runStrategyBacktest({ source, symbol, timeframe, from, to, inputs, properties })
//       Compile Pine source via translate_light, attach as a study with the
//       `StrategyScript@tv-scripting-101!` type, await `study_completed`, then
//       harvest the `du` data updates that contain the report / trades / equity.
//
// References (consensus across community libs):
//   - Mathieu2301/TradingView-API: https://github.com/Mathieu2301/TradingView-API/blob/main/src/client.js
//   - Mathieu2301/TradingView-API study attach: https://github.com/Mathieu2301/TradingView-API/blob/main/src/chart/study.js
//   - rongardF/tvdatafeed (auth flow & framing).
//
// Notes:
//   - The `dataCompressed` field of strategy output is gzip+base64. We use
//     `pako.ungzip` for portability (works everywhere Node runs without a
//     native zlib dep mismatch).
//   - All `await once(...)` calls have a 60s timeout to avoid hangs.
//   - On any decompress / parse failure we surface the raw payload under
//     `raw_data` rather than throwing.
//
// TODO: verify against live capture — the exact set of `du` keys for a
// strategy backtest may differ between TradingView versions.

import WebSocket from 'ws';
import pako from 'pako';
import { encodeFrame, encodeRaw, parseFrames, genSessionId } from './ws_protocol.js';
import { translateLight } from './pine_facade.js';

const WS_URL = 'wss://data.tradingview.com/socket.io/websocket?from=chart&type=chart';
const ORIGIN = 'https://www.tradingview.com';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 60_000;

/** Convert ISO/Unix-like timestamps into seconds since epoch. */
function toEpochSeconds(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const ms = Date.parse(String(value));
  if (Number.isNaN(ms)) return undefined;
  return Math.floor(ms / 1000);
}

/** Wrap a value so it matches TradingView's `{ v: ... }` input convention. */
function wrapPineInputs(inputs = {}) {
  const out = {};
  for (const [key, val] of Object.entries(inputs)) {
    if (val !== null && typeof val === 'object' && 'v' in val) {
      out[key] = val;
    } else {
      out[key] = { v: val, f: true, t: typeof val === 'number' ? 'integer' : 'text' };
    }
  }
  return out;
}

/** Decompress base64-gzipped JSON; return parsed object or null on failure. */
function decompressDataField(b64) {
  if (!b64 || typeof b64 !== 'string') return null;
  try {
    const buf = Buffer.from(b64, 'base64');
    const text = pako.ungzip(buf, { to: 'string' });
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export class TVWebSocketClient {
  /**
   * @param {object} opts
   * @param {string} [opts.authToken]   "unauthorized_user_token" or a real token
   * @param {string} [opts.cookieHeader] e.g. "sessionid=...; sessionid_sign=..."
   * @param {AbortSignal} [opts.signal]
   * @param {number}  [opts.timeoutMs]   default 60_000
   */
  constructor({
    authToken = 'unauthorized_user_token',
    cookieHeader,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this.authToken = authToken;
    this.cookieHeader = cookieHeader;
    this.signal = signal;
    this.timeoutMs = timeoutMs;

    /** @type {WebSocket|null} */
    this.ws = null;
    /** Buffer of raw text for incremental frame parsing. */
    this._buffer = '';
    /** Map<method, Set<handler>> */
    this._handlers = new Map();
    /** Pending promises awaiting WS error/close so we can reject them. */
    this._pending = new Set();
    /** Resolved once the auth handshake completes. */
    this._readyPromise = null;
    this._closed = false;
    this._sessionId = null;
  }

  // ------------------------------------------------------------------ connect

  async connect() {
    if (this._readyPromise) return this._readyPromise;

    this._readyPromise = new Promise((resolve, reject) => {
      const headers = {
        Origin: ORIGIN,
        'User-Agent': DEFAULT_USER_AGENT,
      };
      if (this.cookieHeader) headers.Cookie = this.cookieHeader;

      const ws = new WebSocket(WS_URL, { headers });
      this.ws = ws;

      const onAbort = () => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('aborted'));
      };
      if (this.signal) {
        if (this.signal.aborted) return onAbort();
        this.signal.addEventListener('abort', onAbort, { once: true });
      }

      ws.on('open', () => { /* await session frame before declaring ready */ });

      ws.on('message', (data) => {
        try {
          this._ingest(data);
        } catch (err) {
          this._failPending(err);
        }
      });

      ws.on('error', (err) => {
        this._failPending(err);
        if (!this._sessionId) reject(err);
      });

      ws.on('close', () => {
        this._closed = true;
        this._failPending(new Error('websocket closed'));
      });

      // Once we see the session frame, send auth + locale and resolve ready.
      this.once('__session__')
        .then((sess) => {
          this._sessionId = sess?.payload?.session_id ?? null;
          this.send('set_auth_token', [this.authToken]);
          this.send('set_locale', ['en', 'US']);
          resolve(this);
        })
        .catch(reject);
    });

    return this._readyPromise;
  }

  // -------------------------------------------------------------- frame ingest

  _ingest(data) {
    const text = typeof data === 'string' ? data : data.toString('utf8');
    this._buffer += text;

    let consumed = 0;
    for (const frame of parseFrames(this._buffer)) {
      consumed += frame.raw.length;

      if (frame.kind === 'heartbeat') {
        // Echo heartbeats back unchanged (re-wrapped).
        try { this.ws.send(encodeRaw(frame.payload)); } catch { /* socket dying */ }
        continue;
      }

      if (frame.kind === 'session') {
        this._dispatch('__session__', frame);
        continue;
      }

      if (frame.kind === 'message') {
        this._dispatch(frame.m, frame);
        // Also dispatch a wildcard for debugging consumers.
        this._dispatch('*', frame);
        continue;
      }

      // unknown — ignore.
    }
    if (consumed > 0) this._buffer = this._buffer.slice(consumed);
  }

  _dispatch(method, frame) {
    const set = this._handlers.get(method);
    if (!set) return;
    for (const handler of [...set]) {
      try { handler(frame); } catch { /* swallow handler error */ }
    }
  }

  _failPending(err) {
    for (const reject of [...this._pending]) {
      try { reject(err); } catch { /* ignore */ }
    }
    this._pending.clear();
  }

  // ------------------------------------------------------------------ public

  send(method, params) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`cannot send ${method}: socket not open`);
    }
    this.ws.send(encodeFrame(method, params));
  }

  on(method, handler) {
    let set = this._handlers.get(method);
    if (!set) { set = new Set(); this._handlers.set(method, set); }
    set.add(handler);
    return () => this.off(method, handler);
  }

  off(method, handler) {
    const set = this._handlers.get(method);
    if (set) set.delete(handler);
  }

  /**
   * Resolve with the next frame whose method matches `messageMethod`. Optional
   * `predicate(frame) => bool` filter for matching by params.
   * Rejects on timeout or socket error.
   */
  once(messageMethod, predicate, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        this._pending.delete(reject);
        reject(new Error(`timeout waiting for ${messageMethod} (${timeoutMs}ms)`));
      }, timeoutMs);
      this._pending.add(reject);

      off = this.on(messageMethod, (frame) => {
        if (predicate && !predicate(frame)) return;
        clearTimeout(timer);
        off();
        this._pending.delete(reject);
        resolve(frame);
      });
    });
  }

  close() {
    this._closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------------- OHLCV

  async getOHLCV({ symbol, timeframe = '1D', count = 5000, from, to } = {}) {
    if (!symbol) throw new Error('symbol is required');
    await this.connect();

    const csId = genSessionId('cs_');
    const seriesSym = 'sds_sym_1';
    const seriesId = 'sds_1';
    const tfMinutes = timeframeToTvResolution(timeframe);

    const bars = [];
    const seenIndices = new Set();
    const collect = (frame) => {
      const data = frame.p?.[1];
      if (!data || typeof data !== 'object') return;
      // Look for `sds_1.s` array of { i, v: [...] }
      const candidates = [];
      for (const v of Object.values(data)) {
        if (v && typeof v === 'object' && Array.isArray(v.s)) candidates.push(v.s);
      }
      for (const arr of candidates) {
        for (const row of arr) {
          if (!row || !Array.isArray(row.v)) continue;
          if (seenIndices.has(row.i)) continue;
          seenIndices.add(row.i);
          const [time, open, high, low, close, volume] = row.v;
          bars.push({ time, open, high, low, close, volume });
        }
      }
    };
    const offDu = this.on('du', collect);
    const offTs = this.on('timescale_update', collect);

    try {
      this.send('chart_create_session', [csId, '']);
      const symbolSpec = JSON.stringify({ symbol, adjustment: 'splits' });
      this.send('resolve_symbol', [csId, seriesSym, `=${symbolSpec}`]);

      // create_series with from/to (as range) is unsupported by the public
      // API; we use bar count and walk back via request_more_data if needed.
      const initialCount = Math.min(count, 5000);
      this.send('create_series', [csId, seriesId, 's1', seriesSym, tfMinutes, initialCount, '']);
      await this.once('series_completed');

      // Walk back if more bars are needed.
      let safety = 20;
      const fromSec = toEpochSeconds(from);
      while (safety-- > 0) {
        const have = bars.length;
        const earliest = bars.length ? Math.min(...bars.map((b) => b.time)) : null;
        const needMore = have < count && (!fromSec || (earliest !== null && earliest > fromSec));
        if (!needMore) break;
        this.send('request_more_data', [csId, seriesId, 1000]);
        await this.once('series_completed');
      }
    } finally {
      offDu(); offTs();
      try { this.send('chart_delete_session', [csId]); } catch { /* ignore */ }
    }

    bars.sort((a, b) => a.time - b.time);
    let trimmed = bars;
    const toSec = toEpochSeconds(to);
    const fromSec = toEpochSeconds(from);
    if (fromSec !== undefined) trimmed = trimmed.filter((b) => b.time >= fromSec);
    if (toSec !== undefined) trimmed = trimmed.filter((b) => b.time <= toSec);
    if (trimmed.length > count) trimmed = trimmed.slice(-count);

    return { symbol, timeframe, bars: trimmed };
  }

  // -------------------------------------------------------------- backtest

  async runStrategyBacktest({
    source,
    symbol,
    timeframe = '1D',
    from,
    to,
    inputs = {},
    properties = {},
  } = {}) {
    if (!source) throw new Error('source is required');
    if (!symbol) throw new Error('symbol is required');
    await this.connect();

    // 1. Compile Pine source. The pine_facade contract is:
    //    translateLight({ source }) -> { compiled, errors, IL?, ilTemplate? }
    const compileRes = await translateLight({ source });
    const il = compileRes?.IL ?? compileRes?.ilTemplate ?? null;
    if (!il || compileRes?.compiled === false) {
      const errs = compileRes?.errors ?? ['unknown compile error'];
      const err = new Error(`Pine compile failed: ${JSON.stringify(errs)}`);
      err.compile = compileRes;
      throw err;
    }

    const csId = genSessionId('cs_');
    const seriesSym = 'sds_sym_1';
    const seriesId = 'sds_1';
    const studyId = 'st_1';
    const tfMinutes = timeframeToTvResolution(timeframe);

    // Buckets we fill from `du` frames after study attach.
    let report = null;
    let trades = null;
    let equity = null;
    let equityPercent = null;
    let performance = null;
    let settings = null;
    let rawDataCompressed = null;

    const onDu = (frame) => {
      const data = frame.p?.[1];
      if (!data || typeof data !== 'object') return;
      const studyBlock = data[studyId];
      if (!studyBlock) return;
      // The study payload may be in `st`, `ns`, or directly on the block.
      const candidates = [];
      if (Array.isArray(studyBlock.st)) candidates.push(...studyBlock.st);
      if (Array.isArray(studyBlock.ns)) candidates.push(...studyBlock.ns);
      if (studyBlock.st && !Array.isArray(studyBlock.st)) candidates.push(studyBlock.st);
      for (const cand of candidates) {
        const v = cand?.v ?? cand;
        if (!v || typeof v !== 'object') continue;
        if (v.report !== undefined) report = v.report;
        if (v.trades !== undefined) trades = v.trades;
        if (v.equity !== undefined) equity = v.equity;
        if (v.equityPercent !== undefined) equityPercent = v.equityPercent;
        if (v.performance !== undefined) performance = v.performance;
        if (v.settings !== undefined) settings = v.settings;
        if (v.dataCompressed !== undefined) rawDataCompressed = v.dataCompressed;
      }
    };
    const offDu = this.on('du', onDu);

    try {
      this.send('chart_create_session', [csId, '']);
      const symbolSpec = JSON.stringify({ symbol, adjustment: 'splits' });
      this.send('resolve_symbol', [csId, seriesSym, `=${symbolSpec}`]);
      this.send('create_series', [csId, seriesId, 's1', seriesSym, tfMinutes, 5000, '']);
      await this.once('series_completed');

      // Build the strategy-attach payload.
      const fromSec = toEpochSeconds(from);
      const toSec = toEpochSeconds(to);
      const studyArgs = {
        text: il,
        pineId: compileRes?.pineId ?? 'PUB;tradingview-mcp-strategy',
        pineVersion: compileRes?.pineVersion ?? '1.0',
        // Strategy-only properties — defaults are sane for most equities/crypto.
        'pineFeatures.v': JSON.stringify({ indicator: 1, plot: 1, ta: 1, math: 1, str: 1, request: 1 }),
        'pineFeatures.f': true,
        'pineFeatures.t': 'text',
        'currency.v': properties.currency ?? 'USD',
        'currency.f': true,
        'currency.t': 'text',
        ...(fromSec !== undefined ? { 'from_date.v': fromSec, 'from_date.f': true, 'from_date.t': 'integer' } : {}),
        ...(toSec   !== undefined ? { 'to_date.v':   toSec,   'to_date.f':   true, 'to_date.t':   'integer' } : {}),
        // Numeric strategy props.
        ...wrapStrategyProperties(properties),
        // User Pine inputs.
        ...wrapPineInputs(inputs),
      };

      this.send('create_study', [
        csId, studyId, 'st1', seriesId,
        'StrategyScript@tv-scripting-101!',
        studyArgs,
      ]);

      await this.once('study_completed');
      // Give a brief grace period for the `du` frame(s) carrying report data.
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      offDu();
      try { this.send('chart_delete_session', [csId]); } catch { /* ignore */ }
    }

    // Decompress + merge dataCompressed if present.
    let merged = { report, trades, equity, equityPercent, performance, settings };
    if (rawDataCompressed) {
      const decoded = decompressDataField(rawDataCompressed);
      if (decoded && typeof decoded === 'object') {
        merged = {
          report:        decoded.report        ?? merged.report,
          trades:        decoded.trades        ?? merged.trades,
          equity:        decoded.equity        ?? merged.equity,
          equityPercent: decoded.equityPercent ?? merged.equityPercent,
          performance:   decoded.performance   ?? merged.performance,
          settings:      decoded.settings      ?? merged.settings,
        };
      } else {
        merged.raw_data = rawDataCompressed;
      }
    }

    return {
      success: true,
      symbol,
      timeframe,
      source_compiled: true,
      performance: merged.performance ?? merged.report ?? null,
      trades: merged.trades ?? [],
      equity: merged.equity ?? [],
      equity_percent: merged.equityPercent ?? [],
      settings: merged.settings ?? null,
      ...(merged.raw_data ? { raw_data: merged.raw_data } : {}),
    };
  }
}

/** Convert a TradingView-style timeframe string to the integer/string the WS API expects. */
function timeframeToTvResolution(tf) {
  if (!tf) return '60';
  const t = String(tf).trim();
  // Already a TV resolution like "60", "240", "1D", "1W".
  if (/^\d+$/.test(t)) return t;
  if (/^\d+[DWM]$/i.test(t)) return t.toUpperCase();
  // Common shorthand like "1m", "5m", "1h", "4h", "1d".
  const m = t.match(/^(\d+)\s*([smhdwM])$/);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2];
    switch (unit.toLowerCase()) {
      case 's': return `${n}S`;
      case 'm': return String(n);
      case 'h': return String(n * 60);
      case 'd': return `${n}D`;
      case 'w': return `${n}W`;
    }
    if (unit === 'M') return `${n}M`;
  }
  return t; // pass through; let server validate.
}

/** Wrap numeric strategy properties into the `.v/.f/.t` triplets TV expects. */
function wrapStrategyProperties(props = {}) {
  const out = {};
  const numericKeys = [
    'initial_capital', 'commission_value', 'slippage', 'pyramiding',
    'default_qty_value', 'margin_long', 'margin_short',
  ];
  for (const key of numericKeys) {
    if (props[key] !== undefined) {
      out[`${key}.v`] = props[key];
      out[`${key}.f`] = true;
      out[`${key}.t`] = 'integer';
    }
  }
  if (props.commission_type !== undefined) {
    out['commission_type.v'] = props.commission_type;
    out['commission_type.f'] = true;
    out['commission_type.t'] = 'text';
  }
  if (props.default_qty_type !== undefined) {
    out['default_qty_type.v'] = props.default_qty_type;
    out['default_qty_type.f'] = true;
    out['default_qty_type.t'] = 'text';
  }
  return out;
}
