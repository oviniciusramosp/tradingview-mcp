/**
 * Authenticated HTTP module for TradingView REST endpoints.
 *
 * Pulls live cookies from the TradingView Desktop Electron app via CDP
 * (Network.getCookies) and injects them into outbound fetch requests, so we
 * can call authenticated endpoints (scanner, pine-facade, etc.) under the
 * same identity as the running session — no manual login or token wrangling.
 */

import { getClient } from '../connection.js';

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const TV_ORIGIN = 'https://www.tradingview.com';
const TV_REFERER = 'https://www.tradingview.com/';

// Track whether Network domain has been enabled on the active CDP client.
// We can't always rely on the connection module to enable it, and re-enabling
// each call adds latency — so cache once and re-enable lazily on reconnect.
let networkEnabled = false;
let networkEnabledFor = null;

async function ensureNetworkEnabled() {
  const client = await getClient();
  if (networkEnabled && networkEnabledFor === client) return client;
  await client.Network.enable();
  networkEnabled = true;
  networkEnabledFor = client;
  return client;
}

/**
 * Determine whether a cookie domain applies to a target host.
 * Mirrors browser cookie semantics: a leading-dot domain like ".tradingview.com"
 * matches the host itself plus any subdomain.
 */
function cookieMatchesHost(cookieDomain, host) {
  if (!cookieDomain || !host) return false;
  const cd = cookieDomain.toLowerCase();
  const h = host.toLowerCase();
  if (cd === h) return true;
  if (cd.startsWith('.')) {
    const bare = cd.slice(1);
    return h === bare || h.endsWith('.' + bare);
  }
  // Some CDP responses omit the leading dot. Treat as a domain-cookie if the
  // host equals or ends with the domain.
  return h === cd || h.endsWith('.' + cd);
}

/**
 * Fetch cookies from the live TradingView session via CDP.
 *
 * @param {object} opts
 * @param {string[]} [opts.urls] - URLs to scope the cookie request to.
 * @returns {Promise<{ cookies: Array, cookieHeader: string }>}
 */
export async function getCookies({ urls = [TV_ORIGIN] } = {}) {
  const client = await ensureNetworkEnabled();
  const result = await client.Network.getCookies({ urls });
  const cookies = result?.cookies || [];

  // Build a cookie header scoped to the first URL's host (or all hosts if
  // multiple). Keep cookie order deterministic so the header is stable.
  const hosts = urls.map((u) => {
    try { return new URL(u).hostname; } catch { return null; }
  }).filter(Boolean);

  const seen = new Set();
  const parts = [];
  for (const c of cookies) {
    if (!c || !c.name) continue;
    // De-dupe by name; first match wins.
    if (seen.has(c.name)) continue;
    // If hosts are provided, only include cookies that match at least one.
    if (hosts.length > 0) {
      const match = hosts.some((h) => cookieMatchesHost(c.domain, h));
      if (!match) continue;
    }
    seen.add(c.name);
    parts.push(`${c.name}=${c.value}`);
  }

  return {
    cookies,
    cookieHeader: parts.join('; '),
  };
}

/**
 * Build a headers object with TradingView's expected envelope: Cookie, Origin,
 * Referer, User-Agent. Caller-supplied headers win on conflict so we don't
 * clobber e.g. a custom Content-Type.
 */
async function buildHeaders(url, userHeaders = {}) {
  let cookieHeader = '';
  try {
    const { cookieHeader: ch } = await getCookies({ urls: [url] });
    cookieHeader = ch;
  } catch {
    // If CDP isn't reachable we still attempt the request — some endpoints
    // (like translate_light) work anonymously.
  }

  const base = {
    'User-Agent': DEFAULT_UA,
    'Accept': 'application/json, text/plain, */*',
    'Origin': TV_ORIGIN,
    'Referer': TV_REFERER,
  };
  if (cookieHeader) base['Cookie'] = cookieHeader;

  // Normalize user headers to a plain object regardless of input shape.
  const normalized = {};
  if (userHeaders) {
    if (userHeaders instanceof Headers) {
      userHeaders.forEach((v, k) => { normalized[k] = v; });
    } else if (Array.isArray(userHeaders)) {
      for (const [k, v] of userHeaders) normalized[k] = v;
    } else {
      Object.assign(normalized, userHeaders);
    }
  }

  return { ...base, ...normalized };
}

/**
 * Authenticated fetch wrapper. Returns parsed JSON when the response is JSON,
 * otherwise an envelope `{ ok, status, text }`. Throws on non-2xx.
 */
export async function tvFetch(url, options = {}) {
  const headers = await buildHeaders(url, options.headers);
  const resp = await fetch(url, { ...options, headers });

  if (!resp.ok) {
    let body = '';
    try { body = await resp.text(); } catch {}
    const snippet = body && body.length > 500 ? body.slice(0, 500) + '...' : body;
    throw new Error(`tvFetch ${resp.status} ${resp.statusText} for ${url}${snippet ? `: ${snippet}` : ''}`);
  }

  const ct = resp.headers.get('content-type') || '';
  if (ct.includes('application/json') || ct.includes('+json')) {
    return await resp.json();
  }
  const text = await resp.text();
  return { ok: resp.ok, status: resp.status, text };
}

/**
 * Authenticated fetch returning the raw Response (for streaming, binary, or
 * callers that need direct header access).
 */
export async function tvFetchRaw(url, options = {}) {
  const headers = await buildHeaders(url, options.headers);
  const resp = await fetch(url, { ...options, headers });
  if (!resp.ok) {
    let body = '';
    try { body = await resp.text(); } catch {}
    const snippet = body && body.length > 500 ? body.slice(0, 500) + '...' : body;
    throw new Error(`tvFetchRaw ${resp.status} ${resp.statusText} for ${url}${snippet ? `: ${snippet}` : ''}`);
  }
  return resp;
}
