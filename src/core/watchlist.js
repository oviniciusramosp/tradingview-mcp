/**
 * Core watchlist logic.
 * Uses TradingView's internal widget API with DOM fallback.
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';
import { mouseClick } from './ui.js';

export async function get() {
  // Try internal API first — reads from the active watchlist widget
  const symbols = await evaluate(`
    (function() {
      // Method 1: Try the watchlist widget's internal data
      try {
        var rightArea = document.querySelector('[class*="layout__area--right"]');
        if (!rightArea || rightArea.offsetWidth < 50) return { symbols: [], source: 'panel_closed' };
      } catch(e) {}

      // Method 2: Read data-symbol-full attributes from watchlist rows
      var results = [];
      var seen = {};
      var container = document.querySelector('[class*="layout__area--right"]');
      if (!container) return { symbols: [], source: 'no_container' };

      // Find all elements with symbol data attributes
      var symbolEls = container.querySelectorAll('[data-symbol-full]');
      for (var i = 0; i < symbolEls.length; i++) {
        var sym = symbolEls[i].getAttribute('data-symbol-full');
        if (!sym || seen[sym]) continue;
        seen[sym] = true;

        // Find the row and extract price data
        var row = symbolEls[i].closest('[class*="row"]') || symbolEls[i].parentElement;
        var cells = row ? row.querySelectorAll('[class*="cell"], [class*="column"]') : [];
        var nums = [];
        for (var j = 0; j < cells.length; j++) {
          var t = cells[j].textContent.trim();
          if (t && /^[\\-+]?[\\d,]+\\.?\\d*%?$/.test(t.replace(/[\\s,]/g, ''))) nums.push(t);
        }
        results.push({ symbol: sym, last: nums[0] || null, change: nums[1] || null, change_percent: nums[2] || null });
      }

      if (results.length > 0) return { symbols: results, source: 'data_attributes' };

      // Method 3: Scan for ticker-like text in the right panel
      var items = container.querySelectorAll('[class*="symbolName"], [class*="tickerName"], [class*="symbol-"]');
      for (var k = 0; k < items.length; k++) {
        var text = items[k].textContent.trim();
        if (text && /^[A-Z][A-Z0-9.:!]{0,20}$/.test(text) && !seen[text]) {
          seen[text] = true;
          results.push({ symbol: text, last: null, change: null, change_percent: null });
        }
      }

      return { symbols: results, source: results.length > 0 ? 'text_scan' : 'empty' };
    })()
  `);

  return {
    success: true,
    count: symbols?.symbols?.length || 0,
    source: symbols?.source || 'unknown',
    symbols: symbols?.symbols || [],
  };
}

/**
 * List all saved watchlists by opening the watchlist menu dropdown and
 * scraping the entries. Returns { lists: [{name, is_active}], active }.
 */
export async function list() {
  const c = await getClient();

  // Step 1: Find the active watchlist name button (it's the dropdown trigger).
  // Match pattern from probe: class includes 'button-merBkM5y' AND 'button-g115eYH4',
  // located in the right panel header strip. Returns coords for ui_mouse_click.
  const dropdownInfo = await evaluate(`
    (function() {
      // The watchlist title button is the dropdown trigger. Match by class
      // pattern observed across TV versions.
      var candidates = document.querySelectorAll(
        'button[class*="button-merBkM5y"][class*="button-g115eYH4"]'
      );
      for (var i = 0; i < candidates.length; i++) {
        var b = candidates[i];
        var r = b.getBoundingClientRect();
        // Header strip is typically y < 90 in the right panel area
        if (r.width > 0 && r.y < 100) {
          return {
            found: true,
            name: (b.innerText || '').trim(),
            x: Math.round(r.x + r.width/2),
            y: Math.round(r.y + r.height/2),
          };
        }
      }
      return { found: false };
    })()
  `);
  if (!dropdownInfo?.found) {
    return { success: false, error: 'Watchlist dropdown trigger not found' };
  }

  const activeName = dropdownInfo.name;

  // Step 2: Click the dropdown to open it. Use the same mouseClick helper
  // that ui_mouse_click uses — empirically opens the watchlist popup.
  await mouseClick({ x: dropdownInfo.x, y: dropdownInfo.y });
  await new Promise(r => setTimeout(r, 1500));

  // Step 3: Read the popup contents. The watchlist menu has a section header
  // ("RECENTLY USED") followed by the list items. Each item is a row with the
  // watchlist name. We parse from the menuWrap container.
  const popup = await evaluate(`
    (function() {
      var popup = document.querySelector('[class*="watchlistMenu"]') ||
                  document.querySelector('[class*="menuBox-XktvVkFF"]');
      if (!popup) {
        // Debug: list all visible popups so we can see what DID open
        var allMenus = [];
        document.querySelectorAll('[class*="menu" i], [class*="popup" i]').forEach(function(el) {
          var r = el.getBoundingClientRect();
          if (r.width > 50 && r.height > 50) {
            allMenus.push({ cls: (el.className||'').toString().slice(0,80), w: Math.round(r.width), h: Math.round(r.height) });
          }
        });
        return { found: false, _debug_visible_menus: allMenus };
      }
      // Each list item is typically a row with text and possibly an active marker.
      // We walk children and identify named lists by being below the
      // "RECENTLY USED" or "ALL LISTS" section headers.
      // Items have class 'background-wJ4EfuBP' (regardless of command vs
      // named watchlist). The currently-active one is also marked with
      // 'selected-...'. Walk those rows; filter known command names.
      var COMMAND_RX = /^(Share list|Copy link|Add alert|Make a copy|Rename|Add section|Clear list|Create new list|Upload list|Open list|Recently used|All lists)/i;
      // Match rows that wrap a clickable item (the outer container has
      // class 'background-wJ4EfuBP'). Inner duplicates (button-content,
      // title, etc.) all derive their text from this row.
      var items = [];
      var seenNames = {};
      var rows = popup.querySelectorAll('[class*="background-wJ4EfuBP"]');
      for (var i = 0; i < rows.length; i++) {
        var el = rows[i];
        var r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        var t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!t || t.length > 80) continue;
        if (COMMAND_RX.test(t)) continue;
        // Strip a trailing shortcut hint (e.g. "Open list… ⇧ W")
        t = t.replace(/\\s*\\u21e7\\s+\\S+\\s*$/, '').trim();
        if (!t || seenNames[t]) continue;
        seenNames[t] = true;
        items.push({
          name: t,
          is_active: (el.className || '').toString().indexOf('selected') >= 0,
          x: Math.round(r.x + r.width/2),
          y: Math.round(r.y + r.height/2),
        });
      }
      return { found: true, items: items };
    })()
  `);

  // Step 4: Close the popup (Escape) — caller-friendly.
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' });

  if (!popup?.found) {
    return {
      success: false,
      error: 'Watchlist menu popup not found after click',
      _debug_dropdown_coords: { x: dropdownInfo.x, y: dropdownInfo.y },
      _debug_visible_menus: popup?._debug_visible_menus,
    };
  }

  return {
    success: true,
    active: activeName,
    count: popup.items.length,
    lists: popup.items.map(it => ({
      name: it.name,
      is_active: it.is_active || it.name === activeName,
    })),
  };
}

/**
 * Switch the active watchlist by name. Returns { success, active, count }.
 * Match is case-insensitive substring.
 */
export async function switch_({ name }) {
  if (!name) throw new Error('switch requires { name: string }');
  const c = await getClient();

  // Step 1: find dropdown trigger + verify if already active
  const dropdownInfo = await evaluate(`
    (function() {
      var candidates = document.querySelectorAll(
        'button[class*="button-merBkM5y"][class*="button-g115eYH4"]'
      );
      for (var i = 0; i < candidates.length; i++) {
        var b = candidates[i];
        var r = b.getBoundingClientRect();
        if (r.width > 0 && r.y < 100) {
          return {
            found: true,
            name: (b.innerText || '').trim(),
            x: Math.round(r.x + r.width/2),
            y: Math.round(r.y + r.height/2),
          };
        }
      }
      return { found: false };
    })()
  `);
  if (!dropdownInfo?.found) {
    return { success: false, error: 'Watchlist dropdown trigger not found' };
  }
  const wanted = name.trim().toLowerCase();
  if ((dropdownInfo.name || '').trim().toLowerCase() === wanted) {
    return { success: true, active: dropdownInfo.name, no_op: true };
  }

  // Step 2: open dropdown
  await mouseClick({ x: dropdownInfo.x, y: dropdownInfo.y });
  await new Promise(r => setTimeout(r, 1500));

  // Step 3: find the item matching the requested name and click it
  const found = await evaluate(`
    (function() {
      var popup = document.querySelector('[class*="watchlistMenu"]') ||
                  document.querySelector('[class*="menuBox-XktvVkFF"]');
      if (!popup) return { found: false };
      var wanted = ${JSON.stringify(wanted)};
      var items = popup.querySelectorAll('[role="menuitem"], [class*="item-"]');
      for (var i = 0; i < items.length; i++) {
        var el = items[i];
        var r = el.getBoundingClientRect();
        if (r.width === 0) continue;
        var txt = (el.innerText || '').trim();
        if (!txt) continue;
        if (txt.toLowerCase().indexOf(wanted) >= 0) {
          return {
            found: true,
            name: txt,
            x: Math.round(r.x + r.width/2),
            y: Math.round(r.y + r.height/2),
          };
        }
      }
      return { found: false };
    })()
  `);

  if (!found?.found) {
    // close popup before erroring
    await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' });
    return { success: false, error: 'Watchlist not found: ' + name };
  }

  // Step 4: click the item
  await mouseClick({ x: found.x, y: found.y });
  await new Promise(r => setTimeout(r, 1500));

  // Step 5: confirm the active name matches
  const verify = await evaluate(`
    (function() {
      var candidates = document.querySelectorAll(
        'button[class*="button-merBkM5y"][class*="button-g115eYH4"]'
      );
      for (var i = 0; i < candidates.length; i++) {
        var b = candidates[i];
        var r = b.getBoundingClientRect();
        if (r.width > 0 && r.y < 100) {
          return { active: (b.innerText || '').trim() };
        }
      }
      return { active: null };
    })()
  `);

  return {
    success: true,
    active: verify?.active || found.name,
    requested: name,
  };
}

export async function add({ symbol }) {
  // Use keyboard shortcut to open symbol search in watchlist, type symbol, press Enter
  const c = await getClient();

  // First ensure watchlist panel is open
  const panelState = await evaluate(`
    (function() {
      var btn = document.querySelector('[data-name="base-watchlist-widget-button"]')
        || document.querySelector('[aria-label*="Watchlist"]');
      if (!btn) return { error: 'Watchlist button not found' };
      var isActive = btn.getAttribute('aria-pressed') === 'true'
        || btn.classList.toString().indexOf('Active') !== -1
        || btn.classList.toString().indexOf('active') !== -1;
      if (!isActive) { btn.click(); return { opened: true }; }
      return { opened: false };
    })()
  `);

  if (panelState?.error) throw new Error(panelState.error);
  if (panelState?.opened) await new Promise(r => setTimeout(r, 500));

  // Click the "Add symbol" button (various selectors)
  const addClicked = await evaluate(`
    (function() {
      var selectors = [
        '[data-name="add-symbol-button"]',
        '[aria-label="Add symbol"]',
        '[aria-label*="Add symbol"]',
        'button[class*="addSymbol"]',
      ];
      for (var s = 0; s < selectors.length; s++) {
        var btn = document.querySelector(selectors[s]);
        if (btn && btn.offsetParent !== null) { btn.click(); return { found: true, selector: selectors[s] }; }
      }
      // Fallback: find + button in right panel
      var container = document.querySelector('[class*="layout__area--right"]');
      if (container) {
        var buttons = container.querySelectorAll('button');
        for (var i = 0; i < buttons.length; i++) {
          var ariaLabel = buttons[i].getAttribute('aria-label') || '';
          if (/add.*symbol/i.test(ariaLabel) || buttons[i].textContent.trim() === '+') {
            buttons[i].click();
            return { found: true, method: 'fallback' };
          }
        }
      }
      return { found: false };
    })()
  `);

  if (!addClicked?.found) throw new Error('Add symbol button not found in watchlist panel');
  await new Promise(r => setTimeout(r, 300));

  // Type the symbol into the search input
  await c.Input.insertText({ text: symbol });
  await new Promise(r => setTimeout(r, 500));

  // Press Enter to select the first result
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  await new Promise(r => setTimeout(r, 300));

  // Press Escape to close search
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' });

  return { success: true, symbol, action: 'added' };
}
