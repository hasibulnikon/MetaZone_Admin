/* MetaZone Admin -- pure page and audit helpers (no DOM, no network). Loaded by index.html as window.MZ_PAGE_LOGIC
   and by the node unit tests via require(). The server stays the authority. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.MZ_PAGE_LOGIC = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // admin_list_pages / admin_get_user_pages rows -> {pages}. 'settings' (the API Manager) is never shown; rows of kind 'addon' (left in an
  // older database) are not shown either. A row with no kind (older server) is a page.
  const groupPages = (list) => ({ pages: (list || []).filter((p) => p.page_key !== 'settings' && p.kind !== 'addon') });

  const PROTECTED_PAGES = ['dashboard', 'appearance', 'settings'];     // Home + Settings (+ its API manager): the server refuses to switch these off
  const isProtectedPage = (key) => PROTECTED_PAGES.includes(key);

  // True when an RPC error means "this function does not exist on the server" (migration not applied), not "the call failed".
  // PostgREST: "Could not find the function public.X without parameters in the schema cache" (PGRST202); Postgres: "function public.X() does not exist" (42883).
  function isMissingRpcError(message, fn) {
    const m = String(message == null ? '' : message);
    if (fn && !m.includes(fn)) return false;
    return /PGRST202|could not find the function|function [^\n]* does not exist/i.test(m);
  }

  // One line for the "Recent changes" view.
  function auditLine(a) {
    a = a && typeof a === 'object' ? a : {};
    const who = a.actor_email || 'unknown admin';
    const target = a.target == null ? '' : String(a.target);
    if (a.action === 'page_order') {                       // Part 21: the left-menu order of a page was set by a migration
      const d0 = a.detail && typeof a.detail === 'object' ? a.detail : {};
      const was = d0.from != null ? d0.from : d0.old, now = d0.to != null ? d0.to : d0.new;
      return `Menu order${target ? ' · ' + target : ''}${was != null || now != null ? ` (${was == null ? '—' : was} → ${now == null ? '—' : now})` : ''} — ${who}`;
    }
    let d = '';
    try { d = a.detail && typeof a.detail === 'object' ? Object.entries(a.detail).map(([k, v]) => `${k}=${v === null || v === undefined ? '—' : (typeof v === 'object' ? JSON.stringify(v) : v)}`).join(', ') : ''; } catch (e) { d = ''; }
    return `${a.action == null ? 'change' : a.action}${target ? ' · ' + target : ''}${d ? ' (' + d + ')' : ''} — ${who}`;
  }

  // ---- Left-navigation placement (migration 0016). Pure helpers; the server re-checks everything.
  function navVisibleCall(key, visible) { return { fn: 'admin_set_page_nav_visible', args: { p_key: key, p_visible: !!visible } }; }
  // admin_list_page_placement() -> { key: {nav_visible, core, protected} }; null when the answer is not that shape.
  function parsePlacement(data) {
    if (!Array.isArray(data)) return null;
    const out = {};
    for (const r of data) {
      if (!r || typeof r.page_key !== 'string') continue;
      out[r.page_key] = { nav_visible: r.nav_visible !== false, core: r.core === true, protected: r.protected === true || isProtectedPage(r.page_key) };
    }
    return out;
  }
  function navConfirmed(data, key, visible) { return !!data && typeof data === 'object' && data.page_key === key && data.nav_visible === !!visible; }

  return { PROTECTED_PAGES, isProtectedPage, groupPages, isMissingRpcError, auditLine, navVisibleCall, parsePlacement, navConfirmed };
});
