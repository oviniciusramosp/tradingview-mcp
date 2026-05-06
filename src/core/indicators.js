/**
 * Core indicator settings logic.
 */
import { evaluate, safeString } from '../connection.js';
import { ensureReportFresh } from './freshness.js';

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';

/**
 * Read the inputs of a study with metadata: id, name (label), type, options, min, max, step, current.
 * Source: study.metaInfo().inputs[i] zipped with study.getInputValues()[i].
 */
export async function getInputs({ entity_id }) {
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  const data = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var meta = {};
      try { meta = study.metaInfo() || {}; } catch(e) {}
      var metaInputs = Array.isArray(meta.inputs) ? meta.inputs : [];
      var current = [];
      try { current = study.getInputValues() || []; } catch(e) {}
      var byId = {};
      for (var ci = 0; ci < current.length; ci++) byId[current[ci].id] = current[ci].value;
      var out = [];
      for (var i = 0; i < metaInputs.length; i++) {
        var mi = metaInputs[i] || {};
        var id = mi.id || ('in_' + i);
        out.push({
          id: id,
          name: mi.name || mi.title || mi.id || null,
          type: mi.type || null,
          defval: mi.defval !== undefined ? mi.defval : null,
          options: Array.isArray(mi.options) ? mi.options : undefined,
          min: mi.min !== undefined ? mi.min : undefined,
          max: mi.max !== undefined ? mi.max : undefined,
          step: mi.step !== undefined ? mi.step : undefined,
          current: byId[id] !== undefined ? byId[id] : null,
        });
      }
      return { inputs: out, raw_count: current.length };
    })()
  `);
  if (data?.error) throw new Error(data.error);
  return { success: true, entity_id, ...data };
}

/**
 * Resolve a user-supplied input name (label) → in_X id by matching against study.metaInfo().inputs.
 * Case-insensitive. If `label` is already a valid id (in_0, in_1, …) it's returned unchanged.
 */
async function resolveInputKey({ entity_id, label }) {
  if (/^in_\d+$/.test(label)) return label;
  const meta = await getInputs({ entity_id });
  const want = String(label).toLowerCase().trim();
  for (const inp of meta.inputs || []) {
    const cand = String(inp.name || inp.id || '').toLowerCase().trim();
    if (cand === want) return inp.id;
  }
  return null;
}

export async function setInputs({ entity_id, inputs: inputsRaw, refresh = true }) {
  const inputs = inputsRaw ? (typeof inputsRaw === 'string' ? JSON.parse(inputsRaw) : inputsRaw) : undefined;
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  if (!inputs || typeof inputs !== 'object' || Object.keys(inputs).length === 0) {
    throw new Error('inputs must be a non-empty object, e.g. { length: 50 } or { "TP1 Allocation %": 90 }');
  }

  // Resolve label-style keys (e.g. "TP1 Allocation %") to in_X ids
  const resolved = {};
  const unresolved = [];
  for (const [k, v] of Object.entries(inputs)) {
    if (/^in_\d+$/.test(k)) { resolved[k] = v; continue; }
    const id = await resolveInputKey({ entity_id, label: k });
    if (id) resolved[id] = v;
    else unresolved.push(k);
  }

  if (Object.keys(resolved).length === 0) {
    throw new Error(`Could not resolve any input labels: ${unresolved.join(', ')}. Use indicator_get_inputs to inspect available labels/ids.`);
  }

  const inputsJson = JSON.stringify(resolved);
  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var currentInputs = study.getInputValues();
      var overrides = ${inputsJson};
      var updatedKeys = {};
      for (var i = 0; i < currentInputs.length; i++) {
        if (overrides.hasOwnProperty(currentInputs[i].id)) {
          currentInputs[i].value = overrides[currentInputs[i].id];
          updatedKeys[currentInputs[i].id] = overrides[currentInputs[i].id];
        }
      }
      study.setInputValues(currentInputs);
      return { updated_inputs: updatedKeys };
    })()
  `);

  if (result && result.error) throw new Error(result.error);

  let recalculated = false;
  if (refresh) {
    const fresh = await ensureReportFresh({ timeoutMs: 6000 });
    recalculated = fresh.recalculated;
  }

  return {
    success: true,
    entity_id,
    updated_inputs: result.updated_inputs,
    unresolved_labels: unresolved.length > 0 ? unresolved : undefined,
    report_recalculated: recalculated,
  };
}

export async function toggleVisibility({ entity_id, visible, refresh = true }) {
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  if (typeof visible !== 'boolean') throw new Error('visible must be a boolean (true or false)');

  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      study.setVisible(${visible});
      var actualVisible = study.isVisible();
      return { visible: actualVisible };
    })()
  `);

  if (result && result.error) throw new Error(result.error);

  let recalculated = false;
  if (refresh) {
    const fresh = await ensureReportFresh({ timeoutMs: 6000 });
    recalculated = fresh.recalculated;
  }

  return { success: true, entity_id, visible: result.visible, report_recalculated: recalculated };
}
