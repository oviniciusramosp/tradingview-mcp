/**
 * Pine Facade REST client.
 *
 * pine-facade.tradingview.com is the API behind the Pine Editor's "My Scripts"
 * panel. With a live cookie session we can list saved/published/favorite
 * scripts and pull source by ID — useful for the WS module which needs source
 * to call create_study, and for tools that surface the user's library.
 *
 * `translateLight` is a separate anonymous endpoint that compiles Pine source
 * and returns the IL/ilTemplate the WebSocket session uses to instantiate a
 * study without going through the editor UI.
 */

import { tvFetch } from './http.js';

const PINE_FACADE_BASE = 'https://pine-facade.tradingview.com/pine-facade';

/**
 * List the user's Pine scripts filtered by category.
 *
 * @param {object} opts
 * @param {'saved'|'published'|'favorites'} [opts.filter]
 * @returns {Promise<Array>} array of `{ scriptIdPart, scriptName, version, modified, ... }`
 */
export async function listScripts({ filter = 'saved' } = {}) {
  const url = `${PINE_FACADE_BASE}/list/?filter=${encodeURIComponent(filter)}`;
  const result = await tvFetch(url, { method: 'GET' });
  // The endpoint returns a bare array on success; surface it directly.
  if (Array.isArray(result)) return result;
  // Some error responses come back as `{ ok, status, text }` from tvFetch when
  // Content-Type isn't JSON — pass through so callers can inspect.
  if (result && typeof result === 'object') return result;
  return [];
}

/**
 * Fetch the source and metadata of a specific Pine script.
 *
 * @param {object} opts
 * @param {string} opts.id - The scriptIdPart from `listScripts`.
 * @param {string} [opts.version] - Version label or 'last' for the latest.
 * @returns {Promise<object>} `{ source, ...metadata }`
 */
export async function getScript({ id, version = 'last' } = {}) {
  if (!id) throw new Error('getScript requires { id }');
  const url = `${PINE_FACADE_BASE}/get/${encodeURIComponent(id)}/${encodeURIComponent(version)}`;
  return await tvFetch(url, { method: 'GET' });
}

/**
 * Compile Pine source via the anonymous translate_light endpoint.
 * Returns `{ compiled, errors, warnings, IL, ilTemplate }` — the IL and
 * ilTemplate fields are what get fed to WebSocket `create_study`.
 *
 * Note: this endpoint is anonymous (no cookie required), but tvFetch is safe
 * to use here — extra headers don't change the result.
 */
export async function translateLight({ source } = {}) {
  if (typeof source !== 'string') throw new Error('translateLight requires { source: string }');

  const formData = new URLSearchParams();
  formData.append('source', source);

  const url = `${PINE_FACADE_BASE}/translate_light?user_name=Guest&pine_id=00000000-0000-0000-0000-000000000000`;
  const result = await tvFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formData.toString(),
  });

  // Normalize the response into a predictable shape regardless of API quirks.
  const inner = result?.result || {};
  const errors = [];
  const warnings = [];

  if (Array.isArray(inner.errors2)) {
    for (const e of inner.errors2) {
      errors.push({
        line: e?.start?.line,
        column: e?.start?.column,
        end_line: e?.end?.line,
        end_column: e?.end?.column,
        message: e?.message,
      });
    }
  }
  if (Array.isArray(inner.warnings2)) {
    for (const w of inner.warnings2) {
      warnings.push({
        line: w?.start?.line,
        column: w?.start?.column,
        message: w?.message,
      });
    }
  }
  if (result?.error && typeof result.error === 'string') {
    errors.push({ message: result.error });
  }

  return {
    compiled: errors.length === 0,
    errors,
    warnings,
    // IL / ilTemplate are what create_study consumes over WS.
    IL: inner.IL,
    ilTemplate: inner.ilTemplate,
    // Surface the raw payload too so callers that need other fields (metainfo,
    // pine_id, etc.) don't have to re-call.
    raw: result,
  };
}
