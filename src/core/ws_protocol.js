// TradingView WebSocket framing primitives.
//
// Pure functions (no I/O) that handle the on-the-wire frame format used by
// `wss://data.tradingview.com/socket.io/websocket`.
//
// Frame format: `~m~LEN~m~PAYLOAD` where LEN = byte length of PAYLOAD as a
// decimal ASCII integer. PAYLOAD is either a JSON object `{"m":"<method>","p":[args...]}`
// or a heartbeat string of the form `~h~N`. Heartbeats must be echoed back to
// the server unchanged (re-wrapped with the `~m~LEN~m~` envelope).
//
// References (consensus across community libs):
//   - Mathieu2301/TradingView-API: https://github.com/Mathieu2301/TradingView-API/blob/main/src/protocol.js
//   - rongardF/tvdatafeed
//
// Splitter regex: `/~m~(\d+)~m~/` — captures payload byte lengths. After a
// match we consume the next LEN characters as the payload. We keep any
// trailing partial frame in the caller's buffer.
//
// TODO: verify against live capture — TradingView may sometimes send LEN as
// byte length of the UTF-8 encoded payload rather than character length. For
// ASCII JSON (the common case) these are identical.

const FRAME_HEADER_RE = /~m~(\d+)~m~/;

/**
 * Encode a JSON-RPC-ish message frame.
 * @param {string} method
 * @param {any[]} params
 * @returns {string}
 */
export function encodeFrame(method, params) {
  const payload = JSON.stringify({ m: method, p: params });
  return encodeRaw(payload);
}

/**
 * Wrap an already-stringified payload with the `~m~LEN~m~` envelope.
 * Used for heartbeat echoes.
 * @param {string} payload
 * @returns {string}
 */
export function encodeRaw(payload) {
  // Use byte length, not char length — multi-byte safety. JSON itself is
  // typically ASCII for our messages but cookies/strings may not be.
  const len = Buffer.byteLength(payload, 'utf8');
  return `~m~${len}~m~${payload}`;
}

/**
 * Generator that splits a string buffer into TradingView frames.
 *
 * Yields objects of shape:
 *   { kind: 'message',   raw, m, p, payload }
 *   { kind: 'heartbeat', raw }
 *   { kind: 'session',   raw, payload }   // first frame after connect
 *   { kind: 'unknown',   raw, payload }   // any JSON without `m`/`p`/`session_id`
 *
 * Stops at the first frame that cannot be fully read from the buffer. The
 * caller is responsible for tracking how many characters were consumed (use
 * the `raw` slice lengths) and keeping any trailing partial frame.
 *
 * @param {string} buffer
 */
export function* parseFrames(buffer) {
  let cursor = 0;
  while (cursor < buffer.length) {
    const rest = buffer.slice(cursor);
    const match = rest.match(FRAME_HEADER_RE);
    if (!match || match.index !== 0) {
      // Buffer doesn't start with a frame header — bail. Caller should treat
      // anything before the next header as garbage or as a partial frame.
      return;
    }
    const headerLen = match[0].length;
    const payloadLen = Number(match[1]);
    if (rest.length < headerLen + payloadLen) {
      // Partial frame; wait for more data.
      return;
    }
    const payload = rest.slice(headerLen, headerLen + payloadLen);
    const raw = rest.slice(0, headerLen + payloadLen);
    cursor += headerLen + payloadLen;

    // Heartbeat: payload looks like `~h~N`.
    if (payload.startsWith('~h~')) {
      yield { kind: 'heartbeat', raw, payload };
      continue;
    }

    // JSON payload — `{"m":"...","p":[...]}` or session frame `{"session_id":"..."}`
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      yield { kind: 'unknown', raw, payload };
      continue;
    }

    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.m === 'string' && Array.isArray(parsed.p)) {
        yield { kind: 'message', raw, payload: parsed, m: parsed.m, p: parsed.p };
        continue;
      }
      if (typeof parsed.session_id === 'string') {
        yield { kind: 'session', raw, payload: parsed };
        continue;
      }
    }
    yield { kind: 'unknown', raw, payload: parsed };
  }
}

/**
 * Generate a session-style id (`cs_xxxxxxxxxxxx`, `qs_...`, `st_...`, etc.).
 * @param {string} prefix
 * @returns {string}
 */
export function genSessionId(prefix) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let suffix = '';
  for (let i = 0; i < 12; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}${suffix}`;
}
