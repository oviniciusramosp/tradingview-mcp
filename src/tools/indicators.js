import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/indicators.js';

export function registerIndicatorTools(server) {
  server.tool('indicator_set_inputs', 'Change indicator/study input values. Accepts BOTH input IDs (in_4) and labels ("TP1 Allocation %") — labels resolved via metaInfo().inputs. Auto-clicks "Update report" banner if a strategy is affected.', {
    entity_id: z.string().describe('Entity ID of the study (from chart_get_state)'),
    inputs: z.string().describe('JSON string of input overrides. Keys may be IDs (in_0) OR labels ("TP1 Allocation %"). Values are the new values. Note: maxval declared in Pine is NOT enforced — you can set values outside the declared range.'),
    refresh: z.coerce.boolean().optional().describe('Auto-click "Update report" banner and wait for stable metrics (default true). Set false for batch operations.'),
  }, async ({ entity_id, inputs, refresh }) => {
    try { return jsonResult(await core.setInputs({ entity_id, inputs, refresh })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('indicator_get_inputs', 'Introspect a study: returns array of {id, name, type, options, min, max, step, current} from metaInfo().inputs. Use this to discover labels before set_inputs.', {
    entity_id: z.string().describe('Entity ID of the study (from chart_get_state)'),
  }, async ({ entity_id }) => {
    try { return jsonResult(await core.getInputs({ entity_id })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('indicator_toggle_visibility', 'Show or hide an indicator/study on the chart. Auto-clicks "Update report" banner if a strategy is affected.', {
    entity_id: z.string().describe('Entity ID of the study (from chart_get_state)'),
    visible: z.coerce.boolean().describe('true to show, false to hide'),
    refresh: z.coerce.boolean().optional().describe('Auto-recalc Strategy Tester (default true)'),
  }, async ({ entity_id, visible, refresh }) => {
    try { return jsonResult(await core.toggleVisibility({ entity_id, visible, refresh })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
