/* MetaZone Admin -- static single-page app. No secrets here: every action is a database function
   (supabase/migrations) that refuses anyone who is not in admin_users. Hiding a button is cosmetic;
   the server is the authority. All dynamic text is rendered with textContent (never innerHTML). */
(() => {
  'use strict';
  const cfg = window.MZ_ADMIN_CONFIG || {};
  const PAGES = window.MZ_PAGE_LOGIC;                      // pure page / audit helpers (page_logic.js)
  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.publishableKey, {
    auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  // Clickjacking guard (GitHub Pages cannot send frame-ancestors headers): never render inside another site's frame.
  if (window.top !== window.self) { document.body.textContent = 'MetaZone Admin cannot be shown inside a frame.'; throw new Error('framed'); }
  const app = document.getElementById('app');
  let adminEmail = '';
  let tab = 'overview';
  let refreshTimer = null;

  // ---------------------------------------------------------------- helpers
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'value') e.value = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  }
  const fmt = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleString(); };
  const fmtDay = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
  const fmtShort = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
  const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
  function toast(msg, err) {
    const t = h('div', { class: 'toast' + (err ? ' err' : '') }, (err ? '⚠ ' : '✓ ') + msg);
    document.getElementById('toasts').append(t);
    setTimeout(() => t.remove(), err ? 7000 : 3500);
  }
  async function rpc(name, params) {
    const { data, error } = await sb.rpc(name, params || {});
    if (error) throw new Error(error.message || String(error));
    return data;
  }
  async function act(fn, okMsg) {                          // run an admin action with uniform error/ok handling
    try { const r = await fn(); if (okMsg) toast(okMsg); return r; }
    catch (e) { toast(e.message, true); throw e; }
  }
  function modal(title, body, buttons, canClose) {          // canClose (optional, Step 2.4): returns false while closing the window would lose work in progress
    const close = () => { document.removeEventListener('keydown', onKey); ov.remove(); };
    const onKey = (e) => { if (e.key === 'Escape' && (!canClose || canClose())) close(); };
    const foot = h('div', { class: 'foot' }, buttons.map((b) => h('button', {
      class: 'btn ' + (b.cls || ''), type: 'button', id: b.id || null, disabled: b.disabled ? true : null,      // V5 Part 26: optional id / starts-disabled (used by typed-word gates)
      onclick: async (ev) => { ev.target.disabled = true; try { const keep = await b.run(close); if (keep === true) ev.target.disabled = false; } catch (e) { ev.target.disabled = false; } },
    }, b.label)));
    const ov = h('div', { class: 'overlay', role: 'dialog' }, h('div', { class: 'modal' }, h('h2', {}, title), body, foot));
    ov.addEventListener('mousedown', (e) => { if (e.target === ov && (!canClose || canClose())) close(); });
    document.addEventListener('keydown', onKey);
    document.body.append(ov);
    const first = ov.querySelector('input, textarea, select');
    if (first) setTimeout(() => first.focus(), 30);
    return close;
  }
  const confirmBox = (title, text, label, run) => modal(title, h('p', {}, text), [
    { label: 'Cancel', run: (c) => c() }, { label, cls: 'danger', run: async (c) => { await run(); c(); } }]);

  // ------------------------------------------------------------------ auth
  function screenSignIn(msg) {
    app.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'card gate', id: 'gate-signin' }, logoImg('gate-logo', 'assets/logo/metazone-logo.png'),
      h('h1', {}, 'MetaZone Admin'), h('p', {}, 'Administrator sign-in. Only accounts on the admin list can enter.'),
      msg ? h('p', { class: 'warn' }, msg) : null,
      h('button', { class: 'btn primary', id: 'btn-google', onclick: signIn }, 'Sign in with Google'))));
  }
  function screenDenied(email) {
    app.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'card gate', id: 'gate-denied' }, logoImg('gate-logo', 'assets/logo/metazone-logo.png'),
      h('h1', {}, 'Not an administrator'), h('p', {}, `${email || 'This account'} is not on the admin list. Nothing was loaded.`),
      h('button', { class: 'btn', onclick: signOut }, 'Sign out'))));
  }
  async function signIn() {
    const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } });
    if (error) toast(error.message, true);
  }
  async function signOut() { clearInterval(refreshTimer); await sb.auth.signOut(); screenSignIn(); }

  async function boot() {
    const { data } = await sb.auth.getSession();
    const session = data && data.session;
    if (!session) return screenSignIn();
    adminEmail = (session.user && session.user.email) || '';
    try { await rpc('admin_overview'); }                     // the server decides: non-admins get 'forbidden'
    catch (e) { return /forbidden/i.test(e.message) ? screenDenied(adminEmail) : screenSignIn('Could not reach the server: ' + e.message); }
    shell();
  }

  // ----------------------------------------------------------------- shell
  // V8 Part 8: flat left navigation (no groups, no sub-items), one-row top bar (page title left, e-mail + Sign out right).
  const ADMIN_VERSION = '1.1.0';
  let closeMenu = () => {};
  const ICONS = {
    overview: 'M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z',
    users: 'M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z',
    limits: 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z',
    pages: 'M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-5 14H4v-4h11v4zm0-5H4V9h11v4zm5 5h-4V9h4v9z',
    ai: 'M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 16.8 5.8 21.3l2.4-7.4L2 9.4h7.6z',
    payment: 'M20 4H4c-1.11 0-1.99.89-1.99 2L2 18c0 1.11.89 2 2 2h16c1.11 0 2-.89 2-2V6c0-1.11-.89-2-2-2zm0 14H4v-6h16v6zm0-10H4V6h16v2z',
    notices: 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z',
    version: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z',
    addontools: 'M22 9V7h-2V5c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2v-2h2v-2h-2v-2h2v-2h-2V9h2zm-4 10H4V5h14v14zM6 13h5v4H6zm6-6h4v3h-4zM6 7h5v5H6zm6 4h4v6h-4z',
    unified: 'M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-1 9H9V9h10v2zm-4 4H9v-2h6v2zm4-8H9V5h10v2z',
    menu: 'M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z',
  };
  function icon(id) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', ICONS[id] || ICONS.overview); s.append(p); return s;
  }
  const logoImg = (cls, src) => h('img', { class: cls || '', src: src || 'assets/logo/metazone-icon.png', alt: 'MetaZone', width: '64', height: '64' });
  // Flat list, no groups. null = the divider between the everyday screens and the rest.
  const NAV = [['overview', 'Overview'], ['pages', 'Pages'], ['limits', 'Limits & Offers'], ['users', 'Users'], ['ai', 'API Provider Manager'], null,
               ['addontools', 'Addon Tools'], ['unified', 'Unified Library'], ['payment', 'Payment info'], ['version', 'App version'], ['notices', 'Notices']];
  function shell() {
    const nav = h('div', { class: 'nav' }, NAV.map((item) => {
      if (!item) return h('div', { class: 'nav-sep', role: 'separator' });
      const [id, label] = item;
      return h('button', { 'data-tab': id, title: label, class: id === tab ? 'on' : '', onclick: () => go(id) }, icon(id), h('span', {}, label));
    }));
    const shellEl = h('div', { class: 'shell' });
    const setMenu = (open) => { shellEl.classList.toggle('menu-open', open); const b = document.getElementById('btn-menu'); if (b) b.setAttribute('aria-expanded', String(open)); };
    closeMenu = () => setMenu(false);
    const topbar = h('div', { class: 'topbar' },
      h('button', { class: 'menu-btn', id: 'btn-menu', type: 'button', 'aria-label': 'Open menu', 'aria-expanded': 'false', onclick: () => setMenu(!shellEl.classList.contains('menu-open')) }, icon('menu')),
      logoImg('tb-logo'), h('h1', { class: 'crumb', id: 'topbar-title' }), h('span', { class: 'tb-who', title: adminEmail }, adminEmail),
      h('button', { class: 'btn small', id: 'btn-signout', title: 'Sign out', onclick: signOut }, 'Sign out'));
    shellEl.append(h('div', { class: 'scrim', onclick: closeMenu }),
      h('div', { class: 'side' },
        h('div', { class: 'brand' }, logoImg(), h('div', {}, h('b', {}, 'MetaZone'), h('small', {}, 'Admin'))),
        nav,
        h('div', { class: 'who' }, h('span', { class: 'ver' }, 'Admin v' + ADMIN_VERSION))),
      h('div', { class: 'stage' }, topbar, h('div', { class: 'main', id: 'main' })));
    app.replaceChildren(shellEl);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
    go(tab);
    refreshRequestBadge(); setInterval(refreshRequestBadge, 60000); refreshUnifiedBadge(); setInterval(refreshUnifiedBadge, 60000);          // V5 Part 13: pending Developer Import requests -> badge on the Addon Tools nav button (read-only call)
  }
  function setNavBadge(n) {
    const b = document.querySelector('.nav button[data-tab="addontools"]'); if (!b) return; let el = b.querySelector('.nav-badge');
    if (!(n > 0)) { if (el) el.remove(); b.title = 'Addon Tools'; return; }
    if (!el) { el = h('span', { class: 'badge premium nav-badge' }); b.append(el); }
    el.textContent = String(n); b.title = 'Addon Tools: ' + n + ' pending Developer Import request' + (n === 1 ? '' : 's');
  }
  async function refreshRequestBadge() {
    try { const s = await rpc('admin_addon_tools_developer_request_summary'); const n = Number(s && s.pending_count); setNavBadge(Number.isInteger(n) && n >= 0 ? n : 0); } catch (e) { /* 0038 not applied or offline: no badge */ }
  }
  function go(id) {
    tab = id; clearInterval(refreshTimer); closeMenu();
    const tt = document.getElementById('topbar-title');
    if (tt) tt.textContent = (NAV.find((i) => i && i[0] === id) || ['', ''])[1];
    document.querySelectorAll('.nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === id));
    // v0.9.9.10 (Task 3 Phase A): every navigation renders into its OWN fresh #main element and swaps it in. A slower, earlier
    // load keeps a reference to its old (now detached) element, so when it finishes it can only write there -- never into the
    // tab the admin has since moved to. (Previously all loads shared one #main, so the last one to FINISH won, not the last clicked.)
    const old = document.getElementById('main');
    const main = h('div', { class: 'main', id: 'main' }, id === 'overview' ? h('div', { class: 'skel-tiles' }, [0, 1, 2, 3].map(() => h('i'))) : null, h('div', { class: 'skel' }, h('span', { class: 'spin' }), 'Loading…'));
    old.replaceWith(main);
    const page = { overview: pageOverview, users: pageUsers, limits: pageLimits, pages: pagePages, addontools: pageAddonTools, unified: pageUnified, ai: pageAi, payment: pagePayment, notices: pageNotices, version: pageVersion }[id];
    page(main).catch((e) => main.replaceChildren(h('div', { class: 'state-err' }, h('p', {}, 'Error: ' + e.message), h('button', { class: 'btn small', id: 'btn-retry', onclick: () => go(id) }, 'Retry'))));
  }

  // ------------------------------------------------------- Addon Tools (Part 5)
  // The screen lives in addon_tools_admin.js / addon_tools_logic.js; this only hands over the
  // shared helpers so it looks and behaves like the other pages. It uses the admin's own session; the site holds no service key.
  async function pageAddonTools(main) {
    const ui = window.MZ_ADDON_TOOLS_UI;
    if (!ui || !window.MZ_ADDON_TOOLS) { main.replaceChildren(h('p', { class: 'warn' }, 'The Addon Tools screen files did not load (addon_tools_logic.js / addon_tools_admin.js).')); return; }
    await ui.mount(main, { h, rpc, toast, modal, fmt, fmtShort, sb, cfg, setNavBadge });
  }

  // ------------------------------------------------------- Unified Library (Unified Search Part 9)
  // The screen lives in unified_admin.js / unified_logic.js; every action is an admin_unified_* database function (migration 0043) called with the admin's own session.
  async function pageUnified(main) {
    const ui = window.MZ_UNIFIED_UI;
    if (!ui || !window.MZ_UNIFIED) { main.replaceChildren(h('p', { class: 'warn' }, 'The Unified Library screen files did not load (unified_logic.js / unified_admin.js).')); return; }
    await ui.mount(main, { h, rpc, toast, modal, fmt, fmtShort, sb, cfg, setUnifiedBadge });
  }
  function setUnifiedBadge(n, parts) {                     // candidates to review + access requests waiting -> badge on the Unified Library nav button
    const b = document.querySelector('.nav button[data-tab="unified"]'); if (!b) return; let el = b.querySelector('.nav-badge');
    if (!(n > 0)) { if (el) el.remove(); b.title = 'Unified Library'; return; }
    if (!el) { el = h('span', { class: 'badge premium nav-badge' }); b.append(el); }
    const p = parts || {}; const t = [];
    if (p.candidates > 0) t.push(p.candidates + ' candidate' + (p.candidates === 1 ? '' : 's') + ' to review');
    if (p.requests > 0) t.push(p.requests + ' access request' + (p.requests === 1 ? '' : 's'));
    el.textContent = String(n); b.title = 'Unified Library: ' + (t.length ? t.join(', ') : n + ' waiting');
  }
  async function refreshUnifiedBadge() {
    let c = 0, r = 0;
    try { const s = await rpc('admin_unified_library_stats'); c = Number(s && s.datasets && s.datasets.candidate) || 0; } catch (e) { /* 0043 not applied or offline */ }
    try { const s = await rpc('admin_unified_access_get_settings'); r = Number(s && s.pending_requests) || 0; } catch (e) { /* 0044 not applied or offline */ }
    setUnifiedBadge(c + r, { candidates: c, requests: r });
  }

  // -------------------------------------------------------------- overview
  // V8 Part 8: four tiles (Total users, Active now, Generations, Premium), then Generations + Accounts, then Subscriptions + Application.
  // (v0.9.9.6 text:) hierarchy instead of floating boxes. Every number comes from admin_overview;
  // nothing is invented, and no time-series is drawn because the backend returns none.
  // Step 22A: the Adobe Tracker searches panel (admin_tracker_search_stats) was removed; Overview no longer depends on it.
  const stat = (n, l, cls) => h('div', { class: 'stat ' + (cls || '') }, h('div', { class: 'n' }, num(n)), h('div', { class: 'l' }, l));
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
  const miniStat = (n, l, cls) => h('div', { class: 'stat ' + (cls || '') }, h('div', { class: 'n' }, num(n)), h('div', { class: 'l' }, l));
  const barRow = (label, value, of, cls, shown) => h('div', { class: 'bar ' + (cls || '') }, h('span', { class: 'bl', title: label }, label),
    h('div', { class: 'bt' }, h('i', { style: `width:${Math.min(100, pct(value, of))}%` })), h('span', { class: 'bv' }, shown != null ? shown : num(value)));
  const panel = (title, aside, ...kids) => h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, title), aside ? h('span', {}, aside) : null), ...kids);
  async function pageOverview(main) {
    const draw = async () => {
      const o = await rpc('admin_overview'); const u = o.users, g = o.generations, s = o.subscriptions, a = o.app;
      const kpi = (n, l, sub, cls) => h('div', { class: 'stat ' + cls }, h('div', { class: 'n' }, num(n)), h('div', { class: 'l' }, l, sub ? [' · ', h('small', {}, sub)] : null));
      const versions = Object.entries(a.users_by_version || {}).sort((x, y) => y[1] - x[1]);
      const vTotal = versions.reduce((t, [, c]) => t + c, 0);
      const plans = (u.free || 0) + (u.premium || 0);
      main.replaceChildren(
        h('div', { class: 'page-head' },
          h('div', {}, h('h2', {}, 'Overview'), h('p', { class: 'page-sub' }, 'Users, generations and subscriptions at a glance. Refreshes every minute.')),
          h('div', { class: 'ph-actions' }, h('button', { class: 'btn small', id: 'btn-refresh', onclick: draw }, 'Refresh'))),
        h('div', { class: 'kpis', id: 'stats-users' },
          kpi(u.total, 'Total users', null, 'accent'),
          kpi(u.active_now, 'Active now', null, 'ok'),
          kpi(g.total, 'Generations', `${num(g.today)} today`, ''),
          kpi(u.premium, 'Premium', `${num(u.free)} free · ${pct(u.premium, plans)}%`, 'gold')),
        h('div', { class: 'ov-cols' },
          panel('Generations', 'AI metadata / prompt batches', h('div', { id: 'stats-gen' },
            h('div', { class: 'mini' }, miniStat(g.today, 'Today'), miniStat(g.week, 'This week'), miniStat(g.month, 'This month')),
            h('div', { class: 'split', title: 'Share of all-time generations by plan' }, h('i', { class: 'a', style: `width:${pct(g.free, g.total)}%` }), h('i', { class: 'b', style: `width:${pct(g.premium, g.total)}%` })),
            h('div', { class: 'legend' }, h('span', {}, h('i', { style: 'background:var(--accent)' }), `Free ${num(g.free)}`), h('span', {}, h('i', { style: 'background:var(--warning)' }), `Premium ${num(g.premium)}`)),
            h('div', { class: 'sub-gap' }),
            h('div', { class: 'bars' }, barRow('Failed', g.failed, g.total, 'err', `${num(g.failed)} (${pct(g.failed, g.total)}%)`)))),
          panel('Accounts', null, h('div', { class: 'mini' }, miniStat(u.active_today, 'Active today'), miniStat(u.expired_premium, 'Expired premium'), miniStat(u.suspended, 'Suspended')))),
        h('div', { class: 'ov-cols' },
          panel('Subscriptions', null, h('div', { id: 'stats-subs' }, h('div', { class: 'mini' },
            miniStat(s.active_premium, 'Active premium'), miniStat(s.expiring_soon, 'Expiring in 7 days'), miniStat(s.expired, 'Expired'), miniStat(s.recently_activated, 'Activated (7 days)')))),
          panel('Application', `Latest: ${a.latest_version || 'not set'}`, versions.length
            ? h('div', { class: 'bars', id: 'stats-versions' }, versions.slice(0, 8).map(([v, c]) => barRow(v, c, vTotal, v === a.latest_version ? 'ok' : '', `${num(c)}`)))
            : h('p', { class: 'hint', id: 'stats-versions', style: 'margin:0' }, 'No version data yet.'))));
    };
    await draw();
    if (!main.isConnected) return;                           // superseded by a newer navigation while loading: do not start a refresh timer
    refreshTimer = setInterval(() => { if (tab === 'overview') draw().catch(() => {}); }, 60000);
  }

  // ----------------------------------------------------------------- users
  // v0.9.9.6: compact table -- one "User" cell (editable nickname over the email), badges grouped, usage as one block, a
  // single Actions cell. All data columns and every action from before are kept; filters are client-side over loaded rows.
  const PAGE = 50;
  async function pageUsers(main) {
    let offset = 0; let search = ''; let fView = ''; let loaded = 0;
    const rows = h('tbody', { id: 'user-rows' }); const more = h('button', { class: 'btn', id: 'btn-more', onclick: () => load(true) }, 'Load more');
    const note = h('span', { class: 'count-note', id: 'user-count' });
    const box = h('input', { type: 'search', id: 'user-search', placeholder: 'Search by email or nickname…', 'aria-label': 'Search users' });
    let t; box.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { search = box.value.trim(); load(false); }, 250); });
    const applyFilters = () => {
      let shown = 0;
      for (const tr of rows.children) {
        const ok = !fView || (fView === 'free' || fView === 'premium' ? tr.dataset.plan === fView : fView === 'expired' ? tr.dataset.expired === '1' : tr.dataset.status === fView);
        tr.hidden = !ok; if (ok) shown++;
      }
      note.textContent = loaded ? `${shown} of ${loaded} loaded${more.hidden ? '' : ' · more available'}` : '';
    };
    const seg = h('span', { class: 'seg', role: 'group', 'aria-label': 'Show' }, [['', 'All'], ['premium', 'Premium'], ['free', 'Free'], ['expired', 'Expired'], ['suspended', 'Suspended']].map(([v, l]) =>
      h('button', { type: 'button', 'data-v': v, class: v === '' ? 'on' : '', onclick: () => {
        fView = v; seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v)); applyFilters(); } }, l)));
    const cfgNow = await rpc('admin_get_config');
    const threshold = Number(cfgNow.online_threshold_seconds || 600);
    main.replaceChildren(
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'Users'), h('p', { class: 'hint page-sub' }, 'Open Manage for a user to change their plan, status, page access or to delete the account.')),
        h('div', { class: 'ph-actions' }, h('button', { class: 'btn small', onclick: () => load(false) }, 'Refresh'))),
      h('div', { class: 'user-bar' }, box, seg, note),
      h('div', { class: 'tablewrap' }, h('table', { id: 'users-table' }, h('thead', {}, h('tr', {},
        ['User', 'Plan', 'Status', 'Generations', 'Last active', ''].map((c) => h('th', {}, c)))), rows)),
      h('p', { style: 'margin-top:10px' }, more));
    async function load(append) {
      if (!append) { offset = 0; loaded = 0; rows.replaceChildren(); }
      const list = await act(() => rpc('admin_list_users', { p_search: search || null, p_limit: PAGE, p_offset: offset }));
      for (const u of list) rows.append(userRow(u, threshold, () => load(false), cfgNow));
      offset += list.length; loaded += list.length; more.hidden = list.length < PAGE; applyFilters();
    }
    await load(false);
  }
  function userRow(u, threshold, reload, cfgNow) {
    const online = u.last_seen_at && (Date.now() - new Date(u.last_seen_at).getTime()) < threshold * 1000;
    const isPrem = u.plan === 'premium';
    const expired = !!(u.premium_expires_at && new Date(u.premium_expires_at) < new Date());
    return h('tr', { 'data-email': u.email, 'data-plan': isPrem ? 'premium' : 'free', 'data-status': u.status, 'data-expired': expired ? '1' : '0' },
      h('td', { class: 'c-user' }, h('div', { class: 'uemail', title: u.email || u.id }, h('span', { class: 'dot' + (online ? ' on' : ''), title: online ? 'Online now' : 'Offline' }), u.email || u.id),
        u.nickname ? h('div', { class: 'meta2' }, h('small', { 'data-nick': u.id }, u.nickname)) : null),
      h('td', { class: 'c-plan' }, h('span', { class: 'badge' + (isPrem ? ' premium' : '') }, isPrem ? 'Premium' : 'Free'),
        isPrem && u.premium_expires_at ? h('div', { class: 'meta2' }, h('small', {}, (expired ? 'Expired ' : 'Until ') + fmtDay(u.premium_expires_at))) : null),
      h('td', { class: 'c-status' }, h('span', { class: 'badge' + (u.status === 'suspended' ? ' suspended' : u.status === 'active' ? ' ok' : '') }, u.status)),
      h('td', { class: 'c-usage', title: `Today ${num(u.today)} · Week ${num(u.week)} · Month ${num(u.month)} · Total ${num(u.total)}` }, h('b', {}, num(u.total)), h('div', { class: 'meta2' }, h('small', {}, num(u.today) + ' today'))),
      h('td', { class: 'c-seen' }, h('div', { class: 'meta2' }, fmtDay(u.last_seen_at), h('small', {}, u.app_version || '—'))),
      h('td', { class: 'actions c-act' }, h('button', { class: 'btn small', 'data-act': 'manage', onclick: () => userDrawer(u, threshold, reload, cfgNow) }, 'Manage')));
  }
  // One drawer per user: Account (identity, plan, status, history, delete) | Pages (per-user exceptions) | Limits (usage and the plan's caps).
  // Every action calls the same RPC as before; the plan / status / delete dialogs are the existing ones and open above the drawer.
  function userDrawer(u, threshold, reload, cfgNow) {
    document.querySelectorAll('.drawer-scrim').forEach((e) => e.remove());
    const isPrem = u.plan === 'premium', suspended = u.status === 'suspended';
    let dirty = false;
    const close = () => { document.removeEventListener('keydown', onKey); scrim.remove(); if (dirty) reload(); };
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.overlay')) close(); };
    const done = () => { dirty = false; close(); reload(); };            // a plan / status change: leave the stale drawer, refresh the table
    const panes = {}, built = {};
    const kv = (k, v) => h('div', { class: 'kv' }, h('span', {}, k), h('b', {}, v));
    // ---- Account
    const nick = h('input', { type: 'text', class: 'nick', maxlength: '60', placeholder: 'add nickname', value: u.nickname || '', 'aria-label': 'Nickname for ' + u.email, 'data-nick': u.id });
    let last = u.nickname || '';
    const saveNick = async () => {                       // admin-only display name: stored in profiles.nickname, never touches the sign-in identity
      const v = nick.value.trim(); if (v === last) { nick.value = v; return; }
      try { await act(() => rpc('admin_set_nickname', { p_user: u.id, p_nickname: v || null }), v ? 'Nickname saved' : 'Nickname cleared'); last = v; nick.value = v; dirty = true; }
      catch (e) { nick.value = last; }
    };
    nick.addEventListener('change', saveNick);
    nick.addEventListener('keydown', (e) => { if (e.key === 'Enter') nick.blur(); if (e.key === 'Escape') { e.stopPropagation(); nick.value = last; nick.blur(); } });
    const online = u.last_seen_at && (Date.now() - new Date(u.last_seen_at).getTime()) < threshold * 1000;
    panes.account = h('div', {},
      h('section', { class: 'dr-sec' }, h('h3', {}, 'Account'),
        kv('Email', u.email || u.id), h('div', { class: 'kv' }, h('span', {}, 'Nickname'), nick),
        kv('Last active', fmtShort(u.last_seen_at) + (online ? ' · online now' : '')), kv('App version', u.app_version || '—')),
      h('section', { class: 'dr-sec' }, h('h3', {}, 'Plan'),
        h('div', { class: 'kv' }, h('span', {}, isPrem ? 'Premium' : 'Free'), h('b', {}, isPrem && u.premium_expires_at ? 'until ' + fmtDay(u.premium_expires_at) : '—')),
        h('div', { class: 'dr-btns' }, h('button', { class: 'btn small gold', 'data-act': 'premium', onclick: () => premiumModal(u, done) }, isPrem ? 'Extend / edit' : 'Activate Premium'))),
      h('section', { class: 'dr-sec' }, h('h3', {}, 'Status'),
        h('div', { class: 'kv' }, h('span', {}, suspended ? 'Suspended' : 'Active'), h('b', {}, suspended ? 'cannot generate' : '')),
        h('div', { class: 'dr-btns' }, h('button', { class: 'btn small', 'data-act': 'suspend', onclick: () => suspendToggle(u, done) }, suspended ? 'Restore account' : 'Suspend account'))),
      h('section', { class: 'dr-sec' }, h('h3', {}, 'History'),
        h('p', { class: 'hint' }, 'Usage by day, subscription history and recent generations.'),
        h('div', { class: 'dr-btns' }, h('button', { class: 'btn small', 'data-act': 'details', onclick: () => detailsModal(u) }, 'Open details'))),
      u.is_admin ? null : h('section', { class: 'dr-sec danger-zone' }, h('h3', {}, 'Delete account'),
        h('p', { class: 'hint' }, 'Removes the account and its records. You will be asked to type the email.'),
        h('div', { class: 'dr-btns' }, h('button', { class: 'btn small danger', 'data-act': 'delete', onclick: () => deleteUserModal(u, done) }, 'Delete user…'))));
    // ---- Limits (read-only here: the caps are per plan and live in Limits & Offers)
    const cap = (v) => (v == null ? 'Unlimited' : num(v));
    const bonusOn = cfgNow && cfgNow.free_unlimited_until && new Date(cfgNow.free_unlimited_until) > new Date() && !isPrem;
    const pre = isPrem ? 'premium' : 'free';
    panes.limits = h('div', {},
      h('section', { class: 'dr-sec' }, h('h3', {}, 'Usage'), kv('Today', num(u.today)), kv('This week', num(u.week)), kv('This month', num(u.month)), kv('Total', num(u.total))),
      h('section', { class: 'dr-sec' }, h('h3', {}, (isPrem ? 'Premium' : 'Free') + ' plan limits'),
        cfgNow ? [kv('Daily generations', bonusOn ? 'Unlimited (bonus active)' : cap(cfgNow[pre + '_daily_limit'])), kv('Weekly generations', bonusOn ? 'Unlimited (bonus active)' : cap(cfgNow[pre + '_weekly_limit'])), kv('API keys per provider', cap(cfgNow[pre + '_max_keys_per_provider']))] : null,
        h('p', { class: 'hint' }, 'Limits are set per plan, not per user. To change them, use Limits & Offers.'),
        h('div', { class: 'dr-btns' }, h('button', { class: 'btn small', type: 'button', 'data-act': 'to-limits', onclick: () => { dirty = false; close(); go('limits'); } }, 'Open Limits & Offers'))));
    // ---- Pages (loaded when the tab is first opened)
    panes.pages = h('div', { id: 'user-pages-pane' });
    const loadPages = async () => { try { const p = await userPagesPanel(u); panes.pages.replaceChildren(p); } catch (e) { panes.pages.replaceChildren(h('p', { class: 'hint' }, 'Could not load the page list: ' + e.message)); } };
    const tabs = [['account', 'Account'], ['pages', 'Pages'], ['limits', 'Limits']];
    const body = h('div', { class: 'dr-body', role: 'tabpanel' });
    const tabBar = h('div', { class: 'dr-tabs', role: 'tablist' }, tabs.map(([k, l]) => h('button', { type: 'button', role: 'tab', 'data-tab': k, onclick: () => show(k) }, l)));
    function show(k) {
      tabBar.querySelectorAll('button').forEach((b) => { const on = b.dataset.tab === k; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
      body.replaceChildren(panes[k]);
      if (k === 'pages' && !built.pages) { built.pages = true; panes.pages.replaceChildren(h('p', { class: 'hint' }, 'Loading…')); loadPages(); }
    }
    const drawer = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Manage ' + (u.email || u.id), 'data-user': u.email },
      h('header', { class: 'dr-head' }, h('div', { class: 'dr-title' }, h('strong', {}, u.email || u.id),
        h('div', { class: 'badges' }, h('span', { class: 'badge' + (isPrem ? ' premium' : '') }, isPrem ? 'Premium' : 'Free'), h('span', { class: 'badge' + (suspended ? ' suspended' : ' ok') }, u.status))),
        h('button', { class: 'btn small ghost', type: 'button', id: 'btn-drawer-close', 'aria-label': 'Close', onclick: close }, '✕')),
      tabBar, body);
    const scrim = h('div', { class: 'drawer-scrim' }, drawer);
    scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) close(); });
    document.addEventListener('keydown', onKey);
    document.body.append(scrim);
    show('account');
    drawer.querySelector('#btn-drawer-close').focus();
  }
  // Delete user: typed-email confirmation; the SERVER re-checks admin rights, the email match, and refuses self/admin accounts.
  function deleteUserModal(u, reload) {
    const typed = h('input', { type: 'text', id: 'del-user-email', placeholder: 'Type the email to confirm', style: 'width:100%', autocomplete: 'off' });
    modal('Delete user permanently', h('div', {},
      h('p', {}, 'You are about to delete: ', h('b', {}, u.email || u.id), u.nickname ? ` (${u.nickname})` : ''),
      h('p', { class: 'warn' }, 'This removes the account, its plan/subscription, usage history and other records tied to it. It cannot be undone. The person can sign in again later and gets a fresh Free account.'),
      h('div', { class: 'field' }, h('label', {}, 'Type ', h('b', {}, u.email), ' to confirm'), typed)),
    [{ label: 'Cancel', run: (c) => c() }, { label: 'Delete user', cls: 'danger', run: async (c) => {
      if (typed.value.trim().toLowerCase() !== String(u.email || '').toLowerCase()) { toast('The email does not match — nothing was deleted', true); return true; }
      try { await act(() => rpc('admin_delete_user', { p_user: u.id, p_confirm_email: typed.value.trim() }), 'User deleted'); }
      catch (e) { return true; }
      c(); reload();
    } }]);
  }
  function suspendToggle(u, reload) {
    const to = u.status === 'suspended' ? 'active' : 'suspended';
    const run = async () => { await act(() => rpc('admin_set_status', { p_user: u.id, p_status: to }), to === 'active' ? 'Account restored' : 'Account suspended'); reload(); };
    if (to === 'active') run(); else confirmBox('Suspend account', `${u.email} will not be able to generate until restored.`, 'Suspend', run);
  }
  async function premiumModal(u, reload) {
    const cfgNow = await rpc('admin_get_config');
    const days = h('input', { type: 'number', id: 'prem-days', min: '1', max: '3660', value: String(cfgNow.premium_default_days || 30) });
    const note = h('input', { type: 'text', id: 'prem-note', placeholder: 'Payment reference / note (optional)', style: 'width:100%' });
    const exp = h('input', { type: 'datetime-local', id: 'prem-expiry' });
    const isPrem = u.plan === 'premium';
    const body = h('div', {},
      h('p', {}, u.email, isPrem ? ` — Premium until ${fmtDay(u.premium_expires_at)}` : ' — Free'),
      h('div', { class: 'row' }, h('label', { class: 'name' }, isPrem ? 'Add days (extends from current expiry)' : 'Premium for (days)'), days,
        [30, 60, 90, 365].map((d) => h('span', { class: 'chip', onclick: () => { days.value = d; } }, d + ' d'))),
      h('div', { class: 'field' }, h('label', {}, 'Note'), note),
      h('div', { class: 'row' }, h('label', { class: 'name' }, 'Or set an exact expiry'), exp,
        h('button', { class: 'btn small', id: 'btn-set-expiry', onclick: async () => {
          if (!exp.value) return toast('Pick a date and time first', true);
          await act(() => rpc('admin_set_expiry', { p_user: u.id, p_expiry: new Date(exp.value).toISOString(), p_note: note.value || null }), 'Expiry updated');
          document.querySelector('.overlay').remove(); reload();
        } }, 'Set expiry')));
    const buttons = [{ label: 'Close', run: (c) => c() }];
    if (isPrem) buttons.push({ label: 'Deactivate Premium', cls: 'danger', run: async (c) => {
      await act(() => rpc('admin_deactivate_premium', { p_user: u.id, p_note: note.value || null }), 'Premium deactivated'); c(); reload(); } });
    buttons.push({ label: isPrem ? 'Extend' : 'Activate', cls: 'gold', run: async (c) => {
      const r = await act(() => rpc('admin_set_premium', { p_user: u.id, p_days: Number(days.value), p_note: note.value || null }));
      toast(`Premium active until ${fmtDay(r.expires_at)}`); c(); reload(); } });
    modal('Premium subscription', body, buttons);
  }
  async function detailsModal(u) {
    const d = await act(() => rpc('admin_user_detail', { p_user: u.id }));
    const tbl = (head, rows) => h('div', { class: 'tablewrap' }, h('table', { style: 'min-width:0' }, h('tr', {}, head.map((x) => h('th', {}, x))), rows));
    modal(`${u.email}`, h('div', {},
      h('p', {}, `Plan: ${d.plan} · Status: ${d.profile ? d.profile.status : '—'} · Registered ${fmt(d.profile && d.profile.created_at)}`),
      h('h3', {}, 'Usage by day'), tbl(['Day', 'Plan', 'OK', 'Failed'], (d.usage_by_day || []).slice(0, 30).map((r) => h('tr', {}, h('td', {}, r.day), h('td', {}, r.plan), h('td', {}, num(r.ok)), h('td', {}, num(r.failed))))),
      h('h3', { style: 'margin-top:14px' }, 'Subscription history'), tbl(['When', 'Action', 'New expiry', 'Note'], (d.subscription_history || []).map((r) => h('tr', {}, h('td', {}, fmt(r.at)), h('td', {}, r.action), h('td', {}, fmtDay(r.new_expiry)), h('td', {}, r.note || '')))),
      h('h3', { style: 'margin-top:14px' }, 'Recent generations'), tbl(['When', 'Plan', 'Kind', 'OK', 'Provider', 'Model'], (d.recent_events || []).slice(0, 20).map((r) => h('tr', {}, h('td', {}, fmt(r.at)), h('td', {}, r.plan), h('td', {}, r.kind || ''), h('td', {}, r.ok ? 'yes' : 'no'), h('td', {}, r.provider || ''), h('td', {}, r.model || ''))))),
      [{ label: 'Close', run: (c) => c() }]);
  }

  // ------------------------------------------------------- limits & offers
  // A limit field: "Unlimited" checkbox + number. null = unlimited. Returns {node, get, dirty}.
  function limitField(label, initial, presets, key) {
    const unl = h('input', { type: 'checkbox', 'data-key': key + ':unl', id: 'unl-' + key }); unl.checked = initial == null;
    const n = h('input', { type: 'number', min: '0', step: '1', 'data-key': key, value: initial == null ? '' : String(initial), 'aria-label': label });
    const sync = () => { n.disabled = unl.checked; }; unl.addEventListener('change', sync); sync();
    const node = h('div', { class: 'row limit lim-row' }, h('label', { class: 'name', for: 'unl-' + key }, label), n, h('label', { class: 'lim-unl' }, unl, ' Unlimited'),
      h('div', { class: 'limit-chips' }, (presets || []).map((p) => h('span', { class: 'chip', onclick: () => { unl.checked = false; sync(); n.value = p; } }, String(p)))));
    const get = () => (unl.checked ? null : (n.value === '' ? undefined : Number(n.value)));
    return { node, get, initial };
  }
  async function pageLimits(main) {
    const c = await rpc('admin_get_config');
    const f = {
      fd: limitField('Daily generations', c.free_daily_limit, [20, 50, 100], 'free_daily_limit'),
      fw: limitField('Weekly generations', c.free_weekly_limit, [100, 300, 500], 'free_weekly_limit'),
      fk: limitField('API keys per provider', c.free_max_keys_per_provider, [1, 2, 3], 'free_max_keys_per_provider'),
      pd: limitField('Daily generations', c.premium_daily_limit, [500, 1000, 2000], 'premium_daily_limit'),
      pw: limitField('Weekly generations', c.premium_weekly_limit, [3000, 7000], 'premium_weekly_limit'),
      pk: limitField('API keys per provider', c.premium_max_keys_per_provider, [3, 5, 10], 'premium_max_keys_per_provider'),
    };
    const keyOf = { fd: 'free_daily_limit', fw: 'free_weekly_limit', fk: 'free_max_keys_per_provider', pd: 'premium_daily_limit', pw: 'premium_weekly_limit', pk: 'premium_max_keys_per_provider' };
    const adv = {
      premium_max_reservation: h('input', { type: 'number', min: '1', id: 'adv-batch', value: String(c.premium_max_reservation) }),
      reservation_ttl_minutes: h('input', { type: 'number', min: '1', id: 'adv-ttl', value: String(c.reservation_ttl_minutes) }),
      online_threshold_seconds: h('input', { type: 'number', min: '30', id: 'adv-online', value: String(c.online_threshold_seconds) }),
      heartbeat_interval_seconds: h('input', { type: 'number', min: '30', id: 'adv-heartbeat', value: String(c.heartbeat_interval_seconds) }),
    };
    const bonusUntil = c.free_unlimited_until ? new Date(c.free_unlimited_until) : null;
    const bonusOn = bonusUntil && bonusUntil > new Date();
    const setBonus = async (iso) => { await act(() => rpc('admin_set_config', { p_key: 'free_unlimited_until', p_value: iso }), iso ? 'Free bonus set' : 'Free bonus turned off'); go('limits'); };
    const custom = h('input', { type: 'datetime-local', id: 'bonus-custom', 'aria-label': 'Bonus end' });
    // One Save per card: it writes only that card's fields, each one only if it changed (same admin_set_config calls as before).
    const saveBtn = (id, label, fields, advanced) => h('button', { class: 'btn primary small', id, 'data-save': label, onclick: async (ev) => {
      const b = ev.currentTarget; b.disabled = true;
      try {
        if (advanced) { for (const [k, el] of Object.entries(adv)) if (Number(el.value) !== Number(c[k])) await rpc('admin_set_config', { p_key: k, p_value: Number(el.value) }); }
        else for (const k of fields) { const v = f[k].get(); if (v === undefined) throw new Error('Enter a number or tick Unlimited'); if (v !== f[k].initial) await rpc('admin_set_config', { p_key: keyOf[k], p_value: v }); }
        toast('Saved — apps pick the new limits up on their next refresh'); go('limits');
      } catch (e) { toast(e.message, true); b.disabled = false; }
    } }, 'Save');
    const offerRow = h('tr', { 'data-offer': 'free_unlimited', id: 'offer-free-unlimited' },
      h('td', {}, h('strong', {}, 'Free bonus'), h('div', { class: 'hint' }, 'No daily / weekly cap for Free (API-key limit unchanged)')),
      h('td', {}, 'Free'), h('td', { id: 'bonus-status' }, bonusOn ? fmt(bonusUntil) : '—'),
      h('td', {}, h('span', { class: 'badge' + (bonusOn ? ' ok' : '') }, bonusOn ? 'Active' : 'Off')),
      h('td', { class: 'actions' }, h('button', { class: 'btn small danger', id: 'btn-bonus-off', disabled: !bonusOn, onclick: () => setBonus(null) }, 'Turn off')));
    main.replaceChildren(
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'Limits & Offers'),
        h('p', { class: 'hint page-sub' }, 'Tick Unlimited to remove a limit. Changes apply to everyone; desktop apps see them within a few minutes and at the start of every batch.'))),
      h('div', { class: 'two' },
        h('section', { class: 'card', id: 'free-card' }, h('div', { class: 'card-head' }, h('h3', {}, 'Free plan'), saveBtn('btn-save-free', 'free', ['fd', 'fw', 'fk'])), f.fd.node, f.fw.node, f.fk.node),
        h('section', { class: 'card', id: 'premium-card' }, h('div', { class: 'card-head' }, h('h3', {}, 'Premium plan'), saveBtn('btn-save-premium', 'premium', ['pd', 'pw', 'pk'])), f.pd.node, f.pw.node, f.pk.node)),
      h('section', { class: 'card flush', id: 'bonus-card' }, h('h3', {}, 'Offers'),
        h('div', { class: 'tablewrap' }, h('table', { id: 'offers-table' }, h('thead', {}, h('tr', {}, ['Offer', 'Plan', 'Ends', 'Status', ''].map((x) => h('th', {}, x)))), h('tbody', {}, offerRow))),
        h('div', { class: 'offer-set' }, h('span', { class: 'hint' }, 'Start the Free bonus for'),
          [['1 day', 1], ['3 days', 3], ['7 days', 7], ['30 days', 30]].map(([l, d]) => h('button', { class: 'btn small gold', 'data-bonus': d, onclick: () => setBonus(new Date(Date.now() + d * 864e5).toISOString()) }, l)),
          h('span', { class: 'hint' }, 'or until'), custom,
          h('button', { class: 'btn small', id: 'btn-bonus-custom', onclick: () => custom.value ? setBonus(new Date(custom.value).toISOString()) : toast('Pick a date and time', true) }, 'Set'))),
      h('section', { class: 'card', id: 'adv-card' }, h('div', { class: 'card-head' }, h('h3', {}, 'Advanced'), saveBtn('btn-save-advanced', 'advanced', null, true)),
        h('div', { class: 'adv-grid' }, [['Max files per batch (everyone)', 'premium_max_reservation'], ['Hold unused slots for (minutes)', 'reservation_ttl_minutes'],
         ['"Online" if seen within (seconds)', 'online_threshold_seconds'], ['App heartbeat every (seconds)', 'heartbeat_interval_seconds']]
          .map(([l, k]) => h('div', { class: 'row' }, h('label', { class: 'name', for: adv[k].id }, l), adv[k])))));
  }

  // -------------------------------------------------------- payment info
  async function pagePayment(main) {
    const c = await rpc('admin_get_config');
    const inputs = {
      premium_bkash_number: h('input', { type: 'text', id: 'pay-bkash', value: c.premium_bkash_number || '', maxlength: '600' }),
      premium_price_text: h('input', { type: 'text', id: 'pay-price', value: c.premium_price_text || '', maxlength: '600' }),
      premium_contact_text: h('input', { type: 'text', id: 'pay-contact', value: c.premium_contact_text || '', maxlength: '600' }),
      premium_instructions: h('textarea', { id: 'pay-instructions', maxlength: '600' }, c.premium_instructions || ''),
    };
    const pv = { price: h('div', { class: 'pv-price' }), bkash: h('div', { class: 'pv-bkash' }), ins: h('p', { class: 'pv-ins' }), contact: h('div', { class: 'pv-contact' }) };
    const empty = (t) => h('span', { class: 'hint' }, t);
    const draw = () => {
      const v = (k) => inputs[k].value.trim();
      pv.price.replaceChildren(v('premium_price_text') || empty('Price text is empty'));
      pv.bkash.replaceChildren(...(v('premium_bkash_number') ? [h('span', { class: 'hint' }, 'bKash '), h('b', {}, v('premium_bkash_number'))] : [empty('No bKash number')]));
      pv.ins.replaceChildren(v('premium_instructions') || '');
      pv.contact.replaceChildren(v('premium_contact_text') || empty('No contact line'));
    };
    Object.values(inputs).forEach((el) => el.addEventListener('input', draw)); draw();
    main.replaceChildren(
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'Payment info'),
        h('p', { class: 'hint page-sub' }, 'Shown to users on the “I have Premium Access” screen inside MetaZone. Nothing here is stored in the app.'))),
      h('section', { class: 'card pay-grid', id: 'pay-card' },
        h('div', { class: 'pay-form' },
          h('div', { class: 'field' }, h('label', { for: 'pay-bkash' }, 'bKash number'), inputs.premium_bkash_number),
          h('div', { class: 'field' }, h('label', { for: 'pay-price' }, 'Price text (e.g. “Premium: 30 days — 500 BDT”)'), inputs.premium_price_text),
          h('div', { class: 'field' }, h('label', { for: 'pay-contact' }, 'Contact line (e.g. WhatsApp / Facebook)'), inputs.premium_contact_text),
          h('div', { class: 'field' }, h('label', { for: 'pay-instructions' }, 'Instructions'), inputs.premium_instructions),
          h('button', { class: 'btn primary', id: 'btn-save-payment', onclick: async (ev) => {
            const b = ev.currentTarget; b.disabled = true;
            try { for (const [k, el] of Object.entries(inputs)) if ((el.value || '') !== (c[k] || '')) await rpc('admin_set_config', { p_key: k, p_value: el.value });
                  toast('Payment info saved'); go('payment'); }
            catch (e) { toast(e.message, true); b.disabled = false; } } }, 'Save')),
        h('aside', { class: 'pay-preview', id: 'pay-preview', 'aria-label': 'How users see it' }, h('h3', {}, 'How users see it'),
          h('div', { class: 'pv-box' }, h('div', { class: 'pv-title' }, 'Get Premium'), pv.price, pv.bkash, pv.ins, pv.contact),
          h('p', { class: 'hint' }, 'Approximate: the app lays these four texts out in its own style.'))));
  }

  // -------------------------------------------------------------- notices
  async function pageNotices(main, selId) {
    const list = await rpc('admin_list_notices');
    let sel = selId ? list.find((x) => x.id === selId) || null : null;
    const state = (n) => (n.archived ? ['archived', ''] : n.active ? ['active', ' ok'] : ['off', '']);
    const rows = h('div', { id: 'notice-rows', class: 'nt-list', role: 'list' });
    const editor = h('section', { class: 'card nt-editor', id: 'notice-editor' });
    const reload = (id) => act(() => pageNotices(main, id));
    const pick = (n) => { sel = n; drawList(); drawEditor(); };
    function drawList() {
      rows.replaceChildren(...(list.length ? list.map((n) => {
        const [lab, cls] = state(n);
        return h('button', { type: 'button', class: 'nt-item' + (sel && sel.id === n.id ? ' on' : ''), role: 'listitem', 'data-id': n.id, onclick: () => pick(n) },
          h('span', { class: 'nt-body' }, n.body), h('span', { class: 'nt-meta' }, h('span', { class: 'badge' + cls }, lab), n.show_immediately ? h('span', { class: 'badge' }, 'now') : null,
            h('small', {}, 'Priority ' + n.priority + (n.ends_at ? ' · ends ' + fmtDay(n.ends_at) : ''))));
      }) : [h('p', { class: 'empty' }, 'No notices yet.')]));
    }
    function drawEditor() {
      const n = sel;
      const body = h('textarea', { id: 'notice-body', maxlength: '300', placeholder: '🚀 MetaZone v1.0.0 is now available — please update.' }, n ? n.body : '');
      const count = h('span', { class: 'hint' });
      const upd = () => { count.textContent = body.value.length + ' / 300'; }; body.addEventListener('input', upd); upd();
      const active = h('input', { type: 'checkbox', id: 'notice-active' }); active.checked = n ? n.active : true;
      const now = h('input', { type: 'checkbox', id: 'notice-now' }); now.checked = n ? n.show_immediately : false;
      const st = h('input', { type: 'datetime-local', id: 'notice-start', value: n ? localVal(n.starts_at) : '' });
      const en = h('input', { type: 'datetime-local', id: 'notice-end', value: n ? localVal(n.ends_at) : '' });
      const pr = h('input', { type: 'number', id: 'notice-priority', value: n ? String(n.priority) : '0' });
      const payload = () => ({ p_id: n ? n.id : null, p_body: body.value.trim(), p_active: active.checked,
        p_starts_at: st.value ? new Date(st.value).toISOString() : null, p_ends_at: en.value ? new Date(en.value).toISOString() : null,
        p_show_immediately: now.checked, p_priority: Number(pr.value || 0) });
      editor.replaceChildren(
        h('div', { class: 'card-head' }, h('h3', {}, n ? 'Edit notice' : 'New notice'), n ? h('button', { class: 'btn small ghost', type: 'button', onclick: () => pick(null) }, 'New notice instead') : null),
        h('div', { class: 'field' }, h('label', { for: 'notice-body' }, 'Text (max 300 characters)'), body, count),
        h('div', { class: 'row' }, h('label', {}, active, ' Active'), h('label', {}, now, ' Show immediately (ignore start time)')),
        h('div', { class: 'row' }, h('label', { class: 'name', for: 'notice-start' }, 'Starts'), st, h('label', { class: 'name', for: 'notice-end' }, 'Ends'), en),
        h('div', { class: 'row' }, h('label', { class: 'name', for: 'notice-priority' }, 'Priority (higher first)'), pr),
        h('div', { class: 'dr-btns' },
          h('button', { class: 'btn primary', id: 'btn-save-notice', type: 'button', onclick: async (ev) => {
            if (!body.value.trim()) { toast('Write the notice text first', true); return; }
            const b = ev.currentTarget; b.disabled = true;
            try { const r = await act(() => rpc('admin_upsert_notice', payload()), 'Notice saved'); await reload(n ? n.id : (r != null ? r : null)); } catch (e) { b.disabled = false; }
          } }, 'Save'),
          n ? [
            h('button', { class: 'btn', type: 'button', 'data-act': 'toggle', onclick: async () => { await act(() => rpc('admin_upsert_notice', { p_id: n.id, p_body: n.body, p_active: !n.active, p_starts_at: n.starts_at, p_ends_at: n.ends_at, p_show_immediately: n.show_immediately, p_priority: n.priority })); reload(n.id); } }, n.active ? 'Deactivate' : 'Activate'),
            h('button', { class: 'btn', type: 'button', 'data-act': 'archive', onclick: async () => { await act(() => rpc('admin_archive_notice', { p_id: n.id, p_archived: !n.archived })); reload(n.id); } }, n.archived ? 'Unarchive' : 'Archive'),
            h('button', { class: 'btn danger', type: 'button', 'data-act': 'delete', onclick: () => confirmBox('Delete notice', 'This cannot be undone.', 'Delete', async () => { await act(() => rpc('admin_delete_notice', { p_id: n.id }), 'Deleted'); reload(null); }) }, 'Delete')] : null));
    }
    drawList(); drawEditor();
    main.replaceChildren(
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'Notices'),
        h('p', { class: 'hint page-sub' }, 'Shown in MetaZone as a ticker under the header: each active notice once per day per user, highest priority first. Apps pick new notices up within ~5 minutes.')),
        h('div', { class: 'ph-actions' }, h('button', { class: 'btn primary', id: 'btn-new-notice', onclick: () => pick(null) }, 'New notice'))),
      h('div', { class: 'nt-grid' }, rows, editor));
  }
  const localVal = (iso) => { if (!iso) return ''; const d = new Date(iso); const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };

  // ------------------------------------------------------------------ pages
  // V8 Part 22. Columns: Page, Free, Premium, Left menu, Global Switch, Changed. The Global Switch turns a page off for everyone: Free, Premium and
  // per-user settings are then ignored (never deleted) until it is turned on again. A per-user exception (Users -> Manage -> Pages) beats the
  // Free / Premium switches but never the Global Switch. Home and Settings are protected (always on).
  const isProt = (p) => !!(p.locked || p.protected || PAGES.isProtectedPage(p.page_key));
  const isGlobalOff = (p) => !isProt(p) && (p.global_off === true || p.enabled === false);   // global_off from 0040; enabled=false on an older server
  // Compact pill switch: a real button (keyboard + screen reader), state in aria-checked.
  const pill = (on, attrs, label) => h('button', Object.assign({ type: 'button', class: 'sw' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(!!on), 'aria-label': label }, attrs),
    h('span', { class: 'sw-knob' }), h('span', { class: 'sw-text' }, on ? 'On' : 'Off'));
  async function pagePages(main) {
    const list = await rpc('admin_list_pages');
    // Migration 0016: where a page shows. null = the server has no 0016 yet (the Left menu cells then say so).
    let placement = null;
    try { placement = PAGES.parsePlacement(await rpc('admin_list_page_placement')); } catch (e) { placement = null; }
    const planCell = (p, plan) => {
      if (isProt(p)) return h('span', { class: 'hint' }, 'Always on');
      const key = plan === 'free' ? 'enabled_free' : 'enabled_premium', on = p[key] !== false, off = isGlobalOff(p);
      return pill(on, { 'data-act': 'plan-' + plan, disabled: off, title: off ? 'Off for everyone (Global Switch)' : `${on ? 'Switch off' : 'Switch on'} for ${plan} accounts`, onclick: async () => {
        const go2 = async () => { await act(() => rpc('admin_set_page_plan_access', { p_key: p.page_key, p_free: plan === 'free' ? !on : null, p_premium: plan === 'premium' ? !on : null }), `${p.label}: ${plan} ${on ? 'off' : 'on'}`); go('pages'); };
        if (on) confirmBox(`Switch ${p.label} off for ${plan} users?`, `Every ${plan} account loses it, except accounts you have forced it ON for (Users → Manage → Pages). Their data is not touched.`, 'Switch off', go2); else go2();
      } }, `${p.label} for ${plan} accounts`);
    };
    // Left menu = PLACEMENT only: hiding a page here does not disable it (the Global Switch does that).
    const navCell = (p) => {
      if (p.kind !== 'page') return '—';
      if (placement === null) return h('span', { class: 'hint', 'data-state': 'missing', title: 'Apply migration 0013 first' }, 'needs 0013');
      const pl = placement[p.page_key];
      if (!pl) return '—';
      if (isProt(p) || pl.protected) return h('span', { class: 'hint' }, 'Always shown');
      const on = pl.nav_visible, off = isGlobalOff(p);
      return h('button', { type: 'button', class: 'btn small' + (on ? '' : ' danger'), 'data-act': 'nav', disabled: off, title: off ? 'Off for everyone (Global Switch)' : on ? 'Remove from the left menu (the page stays available)' : 'Show in the left menu',
        onclick: async () => {
          const call = PAGES.navVisibleCall(p.page_key, !on);
          try { const data = await rpc(call.fn, call.args); if (!PAGES.navConfirmed(data, p.page_key, !on)) throw new Error('The server did not confirm the change.'); toast(`${p.label}: ${on ? 'hidden from' : 'shown in'} the left menu`); }
          catch (e) { toast('Not changed: ' + e.message, true); }
          go('pages');
        } }, h('span', { class: 'dot' + (on ? ' on' : '') }), on ? 'Shown' : 'Hidden');
    };
    const globalCell = (p) => {
      if (isProt(p)) return h('span', { class: 'hint', title: 'Protected: cannot be switched off' }, 'Always on');
      const on = !isGlobalOff(p);
      return pill(on, { 'data-act': 'toggle', title: on ? 'Turn off for everyone' : 'Turn on for everyone', onclick: async () => {
        const go2 = async () => { await act(() => rpc('admin_set_page_enabled', { p_key: p.page_key, p_enabled: !on }), `${p.label} turned ${on ? 'off' : 'on'} for everyone`); go('pages'); };
        if (on) confirmBox(`Turn off ${p.label} for everyone?`, 'Free, Premium and per-user settings stop applying until you turn it on again. They are kept.', 'Turn off', go2); else go2();
      } }, `${p.label} Global Switch`);
    };
    const pageRow = (p) => h('tr', { 'data-page': p.page_key, class: isGlobalOff(p) ? 'row-off' : null, title: p.page_key },
      h('td', { 'data-col': 'page' }, h('strong', {}, p.label), isGlobalOff(p) ? h('span', { class: 'badge off-tag', 'data-tag': 'global-off' }, 'Off for everyone') : null),
      h('td', { 'data-col': 'free' }, planCell(p, 'free')),
      h('td', { 'data-col': 'premium' }, planCell(p, 'premium')),
      h('td', { 'data-col': 'nav' }, navCell(p)),
      h('td', { 'data-col': 'global' }, globalCell(p)),
      h('td', { 'data-col': 'changed', class: 'hint', title: p.updated_by_email ? 'Changed by ' + p.updated_by_email : null }, fmtDay(p.updated_at)));
    const table = (id, items) => h('div', { class: 'tablewrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Page', 'Free', 'Premium', 'Left menu', 'Global Switch', 'Changed'].map((x) => h('th', {}, x)))),
      h('tbody', { id }, items.map(pageRow))));
    const groups = PAGES.groupPages(list);                   // 'settings' and leftover add-on rows are never shown; order = server order (sort_order)
    main.replaceChildren(
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'Pages'),
        h('p', { class: 'hint page-sub' }, 'Global Switch turns a page off for everyone. Per-user exceptions are in Users → Manage → Pages.'))),
      h('section', { class: 'card flush', id: 'grp-pages' }, h('h3', {}, 'Pages'), table('page-rows', groups.pages)),
      h('section', { class: 'card', id: 'grp-audit' },
        h('div', { class: 'card-head' }, h('h3', {}, 'Recent changes'),
          h('button', { class: 'btn small ghost', type: 'button', id: 'btn-audit-toggle', 'aria-expanded': 'false', 'aria-controls': 'control-audit', onclick: (ev) => {
            const b = ev.currentTarget, el = main.querySelector('#control-audit'); el.hidden = !el.hidden; b.textContent = el.hidden ? 'Show' : 'Hide'; b.setAttribute('aria-expanded', String(!el.hidden)); } }, 'Show')),
        h('div', { id: 'control-audit', hidden: true }, h('p', { class: 'hint' }, 'Loading…'))));
    loadAudit(main.querySelector('#control-audit'));         // this navigation's own box (a global lookup could hit a newer Pages screen)
  }
  async function loadAudit(box) {
    if (!box) return;
    try {
      const rowsA = await rpc('admin_list_control_audit', { p_limit: 30 });
      box.replaceChildren(rowsA.length ? h('ul', { class: 'checks' }, rowsA.map((a) => h('li', {}, h('span', { class: 'hint' }, fmtShort(a.at) + ' '), PAGES.auditLine(a)))) : h('p', { class: 'hint' }, 'No changes recorded yet.'));
    } catch (e) { box.replaceChildren(h('p', { class: 'hint' }, 'Could not load recent changes (apply migration 0011).')); }
  }
  async function userPagesPanel(u) {   // the Pages tab of the Manage drawer: the only place for per-user exceptions (D16)
    const body = h('div', { id: 'user-pages' });
    const rowFor = (p) => {
      const prot = isProt(p), off = isGlobalOff(p);
      const sel = h('select', { 'data-page': p.page_key, disabled: prot || off },
        [['', 'Follow plan'], ['on', 'Force on'], ['off', 'Force off']].map(([v, l]) => h('option', { value: v }, l)));
      sel.value = p.override === true ? 'on' : p.override === false ? 'off' : '';
      sel.addEventListener('change', async () => {
        try {
          render(await act(() => rpc('admin_set_user_page', { p_user: u.id, p_key: p.page_key, p_enabled: sel.value === '' ? null : sel.value === 'on' }), `${p.label} updated`));
        } catch (e) { /* act() already toasted */ }
      });
      return h('tr', { 'data-page': p.page_key, class: off ? 'row-off' : null }, h('td', {}, p.label),
        h('td', {}, prot ? 'Always on (protected)' : off ? 'Off for everyone' : (p.plan_enabled === undefined ? (p.global_enabled ? 'On' : 'Off') : (p.plan_enabled ? 'On' : 'Off') + ' (' + p.plan + ')')),
        h('td', {}, prot ? '—' : sel, off ? h('div', { class: 'hint', 'data-hint': 'global-off' }, 'Off globally: this setting is ignored') : null),
        h('td', {}, h('span', { class: 'badge' + (p.effective ? ' ok' : ' suspended') }, p.effective ? 'Enabled' : 'Disabled')));
    };
    const tbl = (items) => h('div', { class: 'tablewrap' }, h('table', { style: 'min-width:0' },
      h('thead', {}, h('tr', {}, ['Page', 'Their plan gives', 'This user', 'Result'].map((x) => h('th', {}, x)))), h('tbody', {}, items.map(rowFor))));
    const render = (list) => { const g = PAGES.groupPages(list); body.replaceChildren(
      h('h4', { class: 'sub-h' }, 'Exceptions for this user'),
      h('p', { class: 'hint' }, 'Force a page on or off for just this account, whatever its plan. “Follow plan” removes the exception. A page that is off for everyone (Global Switch) stays off whatever is set here.'),
      tbl(g.pages)); };
    render(await act(() => rpc('admin_get_user_pages', { p_user: u.id })));
    return h('div', {}, body, h('div', { class: 'dr-btns' }, h('button', { class: 'btn small', type: 'button', 'data-act': 'pages-reset', onclick: async (ev) => {
      const b = ev.currentTarget; b.disabled = true;
      try { render(await act(() => rpc('admin_reset_user_pages', { p_user: u.id }), 'Reset to global')); } catch (e) { /* toasted */ }
      b.disabled = false; } }, 'Reset all to global')));
  }

  // ------------------------------------------------------ API configuration
  // The Meta Generator provider / model CATALOGUE (migration 0021). Everything the app offers comes from here: add / rename / remove providers and
  // models, switch them on or off, and publish the adapter package a provider needs. Switching something off is mirrored into ai_access so older
  // apps keep honouring it. Apify belongs to Adobe Tracker and is NOT here. Users' API keys are never stored or shown here.
  async function pageAi(main) {
    const PL = window.ProviderLogic;
    const bucket = () => sb.storage.from('ai-providers');
    let list = await rpc('admin_list_ai_catalog');
    // Removed Providers & Models (migration 0026): "Remove" ARCHIVES (nothing is deleted) and the archive stays restorable forever. If the server does not
    // have 0026 yet the list cannot load: then every Remove button is disabled, so no older delete path can be used by accident.
    let removed = { providers: [], models: [] }, archiveReady = true, rmTab = 'providers', rmQuery = '', picked = null, ptab = 'overview';
    const loadRemoved = async () => { try { removed = await rpc('admin_list_removed_ai_catalog'); archiveReady = true; } catch (e) { removed = { providers: [], models: [] }; archiveReady = false; } };
    await loadRemoved();
    let jobs = [];
    const loadJobs = async () => { try { jobs = await rpc('admin_list_ai_force_updates', { p_limit: 30 }); } catch (e) { jobs = []; } };
    await loadJobs();
    const reload = async (fn, okMsg) => { const r = await act(fn, okMsg); list = (r && r.catalog) || (Array.isArray(r) ? r : list); if (r && r.removed) removed = r.removed; draw(); return r; };

    // Restore Default Providers (v1.0.0, 7th Edition): puts back ORIGINAL default providers / models that were deleted. The server function only INSERTS
    // what is missing (ON CONFLICT DO NOTHING): nothing that exists is changed, re-enabled or removed, and no user's API key is involved.
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    function restoreSummary(r) {
      const np = Number(r && r.restored_providers) || 0, nm = Number(r && r.restored_models) || 0;
      const provs = (r && r.providers) || [], models = (r && r.models) || [];
      const body = np + nm === 0
        ? h('p', { id: 'ai-restore-summary' }, 'Nothing to restore: every default provider and model is already in the catalogue. Nothing was changed.')
        : h('div', { id: 'ai-restore-summary' },
          h('p', {}, `Restored ${plural(np, 'provider', 'providers')} and ${plural(nm, 'model', 'models')}.`),
          provs.length ? h('p', { class: 'hint' }, 'Providers: ' + provs.join(', ')) : null,
          models.length ? h('p', { class: 'hint' }, 'Models: ' + models.map((m) => `${m.provider} / ${m.model}`).join(', ')) : null,
          h('p', { class: 'hint' }, 'Existing providers and models were not changed.'));
      modal('Default providers restored', body, [{ label: 'OK', cls: 'primary', run: (c) => c() }]);
    }
    function restoreDefaults() {
      // V5 Part 26: typed gate. Restore stays disabled until the box holds "restore" (trim, any case). Cancel is the default focus; Esc / click outside only close.
      const typed = h('input', { type: 'text', id: 'ai-restore-confirm', placeholder: 'Type restore to enable the button', style: 'width:100%', autocomplete: 'off' });
      const gateOk = () => typed.value.trim().toLowerCase() === 'restore';
      const closeDlg = modal('Restore default providers?', h('div', {},
        h('p', { class: 'warn', id: 'ai-restore-warning' }, 'Warning: this changes the live provider and model list. Default providers and models missing from the catalogue will be added back, which can disturb a carefully arranged working list. Only continue if you really want that.'),
        h('p', {}, 'The original default providers (OpenRouter, Gemini, Mistral, Groq, Cerebras, OpenAI, Claude, Grok) and their default models that are missing from this catalogue will be added back, with their original settings.'),
        h('p', {}, 'Providers and models that already exist stay exactly as they are: nothing is overwritten, re-enabled or removed, and custom providers, custom models and provider packages are untouched. Default models you removed from a provider that still exists are added back too.'),
        h('p', { class: 'hint' }, 'Safe to repeat: it never creates duplicates. Users’ API keys are not involved.'),
        h('div', { class: 'field' }, h('label', {}, 'Type ', h('b', {}, 'restore'), ' to confirm'), typed)), [
        { label: 'Cancel', id: 'ai-restore-cancel', run: (c) => c() },
        { label: 'Restore', id: 'ai-restore-go', cls: 'danger', disabled: true, run: async (c) => {
          if (!gateOk()) return true;                                  // never act without the word, whatever enabled the button
          const r = await act(() => rpc('admin_restore_default_ai_catalog'));
          if (r && Array.isArray(r.catalog)) list = r.catalog; else { try { list = await rpc('admin_list_ai_catalog'); } catch (e) { /* keep what is shown */ } }
          c(); draw(); restoreSummary(r);
        } }]);
      const go = document.getElementById('ai-restore-go');
      typed.addEventListener('input', () => { go.disabled = !gateOk(); });
      typed.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (gateOk() && !go.disabled) go.click(); } });   // Enter on an empty / wrong box does nothing
      setTimeout(() => { const c = document.getElementById('ai-restore-cancel'); if (c) c.focus(); }, 60);   // modal() focuses the first input after 30 ms; the default focus here is Cancel
      return closeDlg;
    }

    // Force Update: preview first (target, version, size, summary), then an explicit confirmation. The server refuses a push whose confirmation value
    // is not the one the preview returned, so there is no way to push without having been shown the target.
    async function forceModal(scope, prov, model) {
      let pv;
      try { pv = await act(() => rpc('admin_preview_ai_force_update', { p_scope: scope, p_provider: prov.provider, p_model: model ? model.id : null, p_package_id: null })); } catch (e) { return; }
      const lines = PL.previewLines(pv);
      const note = h('input', { id: 'fu-note', class: 'input', placeholder: 'Optional note shown to you in the job list' });
      modal(scope === 'model' ? `Force update model ${model.id}` : `Force update ${prov.provider}`, h('div', { id: 'fu-preview' },
        h('p', {}, 'This is a mandatory update, not a notice: every device that is online installs it automatically; offline devices install it as soon as they are back online. API keys and user data are never touched.'),
        h('table', { class: 'inner-table' }, h('tbody', {}, lines.map(([k, v]) => h('tr', {}, h('th', {}, k), h('td', { style: k === 'Warning' ? 'color:#e5a24c' : '' }, String(v)))))),
        pv.duplicate_job ? h('p', { class: 'hint', id: 'fu-dup' }, 'The same update is already active. Confirming returns that job; nothing is duplicated.') : null,
        h('div', { class: 'field' }, h('label', {}, 'Note'), note)), [
        { label: 'Cancel', run: (c) => c() },
        { label: 'Push force update', cls: 'danger', run: async (c) => {
          try {
            const r = await act(() => rpc('admin_push_ai_force_update', { p_scope: scope, p_provider: prov.provider, p_model: model ? model.id : null, p_package_id: null, p_confirm: pv.confirm, p_note: note.value.trim() }),
              null);
            toast(r.duplicate ? 'Already active - no duplicate job was created' : 'Force update queued'); jobs = r.jobs || jobs; draw(); c();
          } catch (e) { return true; }
        } }]);
    }

    function targetsModal(j) {
      const body = h('div', { id: 'fu-targets' }, h('p', { class: 'hint' }, 'Loading…'));
      modal(`Devices for ${j.provider}${j.model_id ? ' / ' + j.model_id : ''} ${j.version || ''}`, body, [{ label: 'Close', run: (c) => c() }]);
      rpc('admin_list_ai_force_update_targets', { p_job: j.id, p_status: null, p_limit: 200 }).then((rows) => {
        body.replaceChildren(rows.length ? h('table', { class: 'inner-table' }, h('thead', {}, h('tr', {}, ['Account', 'Device', 'State', 'Tries', 'Version', 'Updated', 'Reason'].map((x) => h('th', {}, x)))),
          h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, r.user || '—'), h('td', {}, h('code', {}, r.device)), h('td', {}, PL.STATE_LABEL[r.status] || r.status), h('td', {}, r.attempts), h('td', {}, r.version || '—'), h('td', {}, fmtShort(r.updated_at)), h('td', {}, r.error || ''))))) : h('p', {}, 'No device has contacted the server about this update yet.'));
      }).catch((e) => body.replaceChildren(h('p', { class: 'warn' }, e.message)));
    }

    function jobsPanel() {
      const rows = jobs.map((j) => h('tr', { 'data-job': j.id },
        h('td', {}, h('b', {}, j.provider), j.model_id ? h('div', {}, h('code', {}, j.model_id)) : null),
        h('td', {}, (j.kind === 'rollback' ? 'Rollback' : j.scope === 'model' ? 'Model update' : 'Package update') + (j.version ? ' ' + j.version : '')),
        h('td', {}, h('span', { class: 'badge' }, j.status), ' ', h('span', { class: 'hint' }, fmtShort(j.created_at))),
        h('td', { 'data-counts': '1' }, PL.jobSummary(j), j.last_error ? h('div', { class: 'hint', style: 'color:#e5686b' }, 'Last failure: ' + j.last_error) : null),
        h('td', { class: 'actions' }, h('button', { class: 'btn small', 'data-act': 'devices', onclick: () => targetsModal(j) }, 'Devices'),
          PL.canCancelJob(j) ? h('button', { class: 'btn small', 'data-act': 'cancel-job', onclick: () => confirmBox('Cancel this force update?', 'Devices that have not installed it yet stop. Devices that already installed it keep it (use Roll back to undo that).', 'Cancel update', async () => {
            jobs = await act(() => rpc('admin_cancel_ai_force_update', { p_job: j.id }), 'Cancelled'); draw(); }) }, 'Cancel') : null,
          PL.canRollbackJob(j) ? h('button', { class: 'btn small danger', 'data-act': 'rollback-job', onclick: () => confirmBox('Roll back this update?', 'Creates a separate rollback job: devices that installed this update go back to their previous copy. Other devices are not changed.', 'Roll back', async () => {
            const r = await act(() => rpc('admin_rollback_ai_force_update', { p_job: j.id, p_note: '' }), 'Rollback queued'); jobs = r.jobs || jobs; draw(); }) }, 'Roll back') : null)));
      return h('div', { id: 'fu-jobs' }, h('div', { class: 'toolbar' }, h('h3', {}, 'Force updates'),
        h('button', { class: 'btn small', id: 'fu-refresh', onclick: async () => { await loadJobs(); draw(); toast('Refreshed'); } }, 'Refresh')),
        jobs.length ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Target', 'Update', 'Job', 'Devices', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows)))
          : h('p', { class: 'hint' }, 'No force update has been pushed yet.'));
    }

    // ============ OpenAI-compatible Provider Builder + Model Import (v1.0.0, 7th Edition Part 4) ============
    // The provider settings are saved with admin_upsert_ai_openai_provider (0027) and models are imported with admin_import_ai_models (0028, insert-only).
    // The checks run the Part 3 Python runtime through the LOCAL BRIDGE (scripts/provider_bridge.py); this page never calls a provider itself.
    // The provider API key is typed into a password box, sent to the bridge in ONE request and dropped: it is never stored, logged or sent to Supabase.
    const CL = window.CompatLogic;
    const bridge = CL.makeBridge();
    const providerExists = (k) => list.find((x) => x.provider === String(k || '').trim());
    const compatProviders = () => list.filter(CL.isCompat);
    const applyCatalog = (r) => { list = (r && r.catalog) || (Array.isArray(r) ? r : list); if (r && r.removed) removed = r.removed; draw(); };
    const sel = (id, options, value) => { const s = h('select', { id, class: 'input' }, options.map(([v, t]) => h('option', { value: v }, t))); s.value = value; return s; };
    const colorOf = (ok) => (ok === true ? '#4caf7d' : ok === false ? '#e5686b' : '#9aa0aa');

    /** One result of a bridge check -> DOM. Failures say WHAT kind of problem it is (CompatLogic.explainFailure) and never contain the key. */
    function resultNode(label, r) {
      const box = h('div', { class: 'compat-result', style: 'margin:6px 0' });
      if (r && Array.isArray(r.stages)) {                                  // run_checks report
        for (const s of r.stages) box.append(resultNode(CL.stageLabel(s.name), Object.assign({ stage: s.name }, s)));
        box.append(h('div', { style: 'font-weight:600;color:' + colorOf(r.ok) }, r.ok ? '✓ All checks passed' : '✗ The checks stopped at the first failure'));
        return box;
      }
      if (r && r.skipped) { box.append(h('div', { style: 'color:' + colorOf(null) }, `– ${label}: skipped`), h('div', { class: 'hint' }, r.detail || '')); return box; }
      if (r && r.ok === true) {
        const bits = [];
        if (r.http_status) bits.push('HTTP ' + r.http_status);
        if (r.latency_ms != null) bits.push(r.latency_ms + ' ms');
        if (r.count != null) bits.push(r.count + ' models');
        if (r.supports_model_list === false) bits.push('no models endpoint');
        if (r.model) bits.push(r.model + (r.with_image ? ' (with image)' : ''));
        box.append(h('div', { style: 'color:' + colorOf(true) }, `✓ ${label} — OK`), bits.length ? h('div', { class: 'hint' }, bits.join(' · ')) : null,
          r.reply_preview ? h('div', { class: 'hint' }, 'Reply: ' + r.reply_preview) : null,
          r.urls ? h('div', { class: 'hint' }, 'Chat: ' + r.urls.chat + (r.urls.models ? ' · Models: ' + r.urls.models : '')) : null,
          r.detail ? h('div', { class: 'hint' }, r.detail) : null, r.note ? h('div', { class: 'hint' }, r.note) : null);
        for (const w of r.warnings || []) box.append(h('div', { class: 'hint', style: 'color:#e5a24c' }, '! ' + w));
        return box;
      }
      const ex = CL.explainFailure(r);
      box.append(h('div', { style: 'color:' + colorOf(false) }, `✗ ${label} — ${ex.category}`), h('div', { class: 'hint' }, ex.advice));
      if (r && r.error && r.error !== ex.advice && !r.bridgeDown && r.stage !== 'config') box.append(h('div', { class: 'hint' }, 'Details: ' + r.error));
      return box;
    }

    /** Connection box for the local bridge (shared by the provider dialog and the import dialog; address and code are kept in memory for this Admin session). */
    function bridgePanel() {
      const url = h('input', { class: 'input', id: 'br-url', value: bridge.state.url, 'aria-label': 'Bridge address' });
      const tok = h('input', { class: 'input', id: 'br-token', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'Access code from the bridge window', value: bridge.state.token, 'aria-label': 'Bridge access code' });
      const status = h('span', { class: 'hint', id: 'br-status' }, bridge.state.token ? 'Not checked yet.' : 'Not connected.');
      const ensure = () => bridge.configure(url.value, tok.value);
      const btn = h('button', { class: 'btn small', type: 'button', id: 'br-connect', onclick: async () => {
        ensure(); btn.disabled = true; status.style.color = ''; status.textContent = 'Connecting…';
        const r = await bridge.health(); btn.disabled = false;
        status.style.color = colorOf(!!r.ok); status.textContent = r.ok ? '✓ Connected to the local bridge.' : '✗ ' + r.error;
      } }, 'Connect');
      const el = h('details', { class: 'compat-bridge', open: !bridge.state.token },
        h('summary', {}, 'Local bridge (needed for the checks and the model list)'),
        h('p', { class: 'hint' }, 'The checks run the same Python code as the app, on this computer. ' + CL.START_HELP + ' The API key you type below goes only to this bridge for one check; it is not saved.'),
        h('div', { class: 'row' }, url, tok, btn), status);
      return { el, ensure };
    }

    // ------------------------------------------------------------------ add / edit a provider (Built-in, OpenAI-Compatible or Downloaded Package)
    function providerModal(existing, startAdapter) {
      const f = existing || { provider: '', title: '', enabled: true, hidden: false, vision: true, key_url: '', key_hint: '', validate: '', adapter: startAdapter || 'openai_compat', sort_order: (list.length + 1) * 10, failover_order: (list.length + 1) * 10 };
      const inp = (id, v, ph) => h('input', { id, class: 'input', value: v == null ? '' : v, placeholder: ph || '' });
      const key = inp('aip-key', f.provider, 'LettersDigits'), title = inp('aip-title', f.title), url = inp('aip-url', f.key_url, 'https://…'), hint = inp('aip-hint', f.key_hint), val = inp('aip-val', f.validate, 'optional');
      if (existing) key.disabled = true;
      const vision = h('input', { type: 'checkbox', id: 'aip-vision' }); vision.checked = !!f.vision;
      const hidden = h('input', { type: 'checkbox', id: 'aip-hidden' }); hidden.checked = !!f.hidden;
      const enabled = h('input', { type: 'checkbox', id: 'aip-enabled' }); enabled.checked = f.enabled !== false;
      const adapter = h('select', { id: 'aip-adapter', class: 'input' },
        h('option', { value: 'openai_compat' }, 'OpenAI-Compatible (no package needed)'), h('option', { value: 'package' }, 'Downloaded Package'), h('option', { value: 'builtin' }, 'Built-in (part of the app)'));
      adapter.value = f.adapter || 'package';
      // an existing provider's adapter type is never switched silently: a compatible provider stays compatible; Built-in / Package providers cannot become compatible
      if (existing && CL.isCompat(existing)) adapter.disabled = true;
      if (existing && !CL.isCompat(existing)) adapter.querySelector('option[value="openai_compat"]').disabled = true;
      const sort = inp('aip-sort', f.sort_order), fail = inp('aip-fail', f.failover_order);
      const err = h('p', { class: 'hint', id: 'aip-err', style: 'color:#e5686b' });
      let checkedSig = '';   // Part 80: signature of the configuration a real connection check passed for in this dialog

      // ---- OpenAI-compatible section
      const c = CL.configToForm(existing && existing.compat);
      const base = inp('aip-base', c.base_url, 'https://api.example.com/v1');
      const authScheme = sel('aip-auth', [['bearer', 'Bearer token (Authorization header) — most providers'], ['header', 'Custom header (for example x-api-key)']], c.auth_scheme);
      const authHeader = inp('aip-authheader', c.auth_header, 'x-api-key'), authPrefix = inp('aip-authprefix', c.auth_prefix, 'optional text before the key');
      const chatPath = inp('aip-chat', c.chat_path), modelsPath = inp('aip-models', c.models_path, '/models  (empty = the provider has no model list)');
      const timeout = inp('aip-timeout', c.timeout_seconds), tokField = sel('aip-tokfield', [['max_tokens', 'max_tokens'], ['max_completion_tokens', 'max_completion_tokens']], c.max_tokens_field);
      const extra = h('textarea', { id: 'aip-extra', class: 'input', rows: '3', placeholder: 'Name: value   (one per line; never put a key or token here)' }); extra.value = CL.headersToText(c.extra_headers);
      const headerRow = h('div', { class: 'field', id: 'aip-header-row' }, h('label', {}, 'API key header name and optional prefix'), h('div', { class: 'row' }, authHeader, authPrefix));
      const testKey = h('input', { class: 'input', id: 'aip-testkey', type: 'password', autocomplete: 'new-password', spellcheck: 'false', placeholder: 'API key for these checks (not saved)', 'aria-label': 'API key for the checks' });
      const testModel = h('input', { class: 'input', id: 'aip-testmodel', placeholder: 'Model ID to test', list: 'aip-model-list' });
      const modelList = h('datalist', { id: 'aip-model-list' }, ((existing && existing.models) || []).map((m) => h('option', { value: m.id })));
      const withImage = h('input', { type: 'checkbox', id: 'aip-testimage' });
      const out = h('div', { id: 'aip-check-out', 'aria-live': 'polite' });
      const panel = bridgePanel();
      const formValues = () => { const hd = CL.parseHeaderLines(extra.value); return { v: { base_url: base.value, chat_path: chatPath.value, models_path: modelsPath.value, auth_scheme: authScheme.value, auth_header: authHeader.value,
        auth_prefix: authPrefix.value, extra_headers: hd.headers, timeout_seconds: timeout.value, max_tokens_field: tokField.value }, headerErrors: hd.errors }; };
      const checkBtns = [];
      const checkBtn = (id, label, fn, counts) => { const b = h('button', { class: 'btn small', type: 'button', id, onclick: () => runIt(b, label, fn, counts !== false) }, label); checkBtns.push(b); return b; };
      async function runIt(btn, label, fn, counts) {
        const { v, headerErrors } = formValues();
        const problems = CL.missingFields(v).concat(headerErrors);
        if (problems.length) { out.replaceChildren(...problems.map((x) => h('div', { class: 'hint', style: 'color:#e5686b' }, '✗ ' + x))); return; }
        const old = btn.textContent; checkBtns.forEach((b) => { b.disabled = true; }); btn.textContent = 'Checking…'; out.replaceChildren(h('p', { class: 'hint' }, 'Working…'));
        try {
          panel.ensure(); const cfgNow = CL.buildConfig(v); const r = await fn(cfgNow, testKey.value.trim()); out.replaceChildren(resultNode(label.replace(/^(Test|Validate|Fetch|Run) /, ''), r));
          if (counts && r && r.ok === true && !r.skipped) checkedSig = CL.configSignature(cfgNow);   // Part 80: a real connection check passed for exactly this configuration
        }
        finally { checkBtns.forEach((b) => { b.disabled = false; }); btn.textContent = old; }
      }
      // Part 80: provider presets (new providers only): fill the settings, never a key. Everything stays editable.
      const preset = sel('aip-preset', CL.PRESETS.map((p) => [p.id, p.label]), 'custom');
      preset.addEventListener('change', () => {
        const p = CL.presetById(preset.value); if (!p.fill) return;
        adapter.value = 'openai_compat'; if (!existing) { key.value = p.fill.provider; title.value = p.fill.title; }
        base.value = p.fill.base_url; chatPath.value = p.fill.chat_path; modelsPath.value = p.fill.models_path; authScheme.value = 'bearer'; url.value = p.fill.key_url; hint.value = p.fill.key_hint;
        checkedSig = ''; out.replaceChildren(); syncKind();
      });
      const needKey = (k) => (k ? null : { ok: false, stage: 'request', classification: 'INVALID_API_KEY', error: 'Enter the API key for these checks first. It is used once and not saved.' });
      const needModel = () => testModel.value.trim();
      const checks = h('div', { class: 'card compat-checks', id: 'aip-checks', style: 'margin-top:10px' }, h('h3', {}, 'Check this provider'),
        h('p', { class: 'hint' }, 'Nothing is saved by these buttons. “Validate” and “Test Connection” need no key.'), panel.el,
        h('div', { class: 'field' }, h('label', {}, 'API key (only for this check; never stored or sent to the database)'), testKey),
        h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px' },
          checkBtn('aip-b-validate', 'Validate Configuration', (cfg) => bridge.run('validate', cfg), false),
          checkBtn('aip-b-connect', 'Test Connection', (cfg) => bridge.run('connect', cfg)),
          checkBtn('aip-b-auth', 'Test Authentication', async (cfg, k) => needKey(k) || bridge.run('auth', cfg, k)),
          checkBtn('aip-b-models', 'Fetch Models', async (cfg, k) => {
            const r = needKey(k) || await bridge.run('models', cfg, k);
            if (r.ok && Array.isArray(r.models)) { modelList.replaceChildren(...r.models.slice(0, 500).map((m) => h('option', { value: m.id }))); r.detail = 'Use “Import models” on the provider row to add them to the catalogue.'; }
            return r;
          })),
        h('div', { class: 'field' }, h('label', {}, 'Test one model'), h('div', { class: 'row' }, testModel, h('label', { class: 'hint', style: 'white-space:nowrap' }, withImage, ' also send an image')), modelList),
        h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px' },
          checkBtn('aip-b-test', 'Test Selected Model', async (cfg, k) => needKey(k) || (needModel() ? bridge.run('test', cfg, k, { model: needModel(), with_image: withImage.checked }) : { ok: false, stage: 'request', error: 'Enter the model ID to test.' })),
          checkBtn('aip-b-all', 'Run All Checks', async (cfg, k) => bridge.run('all', cfg, k || undefined, { model: needModel() || undefined, with_image: withImage.checked }))), out);
      const compatSection = h('div', { id: 'aip-compat' },
        h('div', { class: 'field' }, h('label', {}, 'Base URL (the provider’s API address, https)'), base),
        h('div', { class: 'field' }, h('label', {}, 'Authentication'), authScheme), headerRow,
        h('details', { class: 'compat-advanced' }, h('summary', {}, 'Advanced settings (the defaults suit most providers)'),
          h('div', { class: 'field' }, h('label', {}, 'Chat completions path'), chatPath),
          h('div', { class: 'field' }, h('label', {}, 'Models listing path (empty = the provider cannot list its models)'), modelsPath),
          h('div', { class: 'field' }, h('label', {}, 'Request timeout in seconds (5–120)'), timeout),
          h('div', { class: 'field' }, h('label', {}, 'Token-limit field name'), tokField),
          h('div', { class: 'field' }, h('label', {}, 'Custom headers (non-secret only; this catalogue is readable by every signed-in user)'), extra)),
        checks);
      const keyCheckRow = h('div', { class: 'field', id: 'aip-val-row' }, h('label', {}, 'Key check type (built-in providers only)'), val);
      const syncKind = () => {
        const comp = adapter.value === 'openai_compat';
        compatSection.style.display = comp ? '' : 'none'; keyCheckRow.style.display = comp ? 'none' : '';
        headerRow.style.display = authScheme.value === 'header' ? '' : 'none';
      };
      adapter.addEventListener('change', syncKind); authScheme.addEventListener('change', syncKind); syncKind();

      const save = async (close) => {
        const comp = adapter.value === 'openai_compat';
        if (!PL.validKey(key.value)) { err.textContent = 'The key must start with a letter and use only letters, digits, . _ - (max 40).'; return true; }
        if (!title.value.trim()) { err.textContent = 'Enter a display title.'; return true; }
        const k = key.value.trim(), clash = !existing && providerExists(k);
        if (clash) { err.textContent = `A provider with the key “${k}” already exists (${CL.adapterLabel(clash.adapter)}). It is not changed or converted: use a new provider key.`; return true; }
        if (!existing && PL.isRemovedProviderKey(removed, k)) { err.textContent = `${k} was removed earlier. Restore it from Removed Providers & Models instead of adding it again; nothing was changed.`; return true; }
        const base_ = { p_key: k, p_title: title.value.trim(), p_hidden: hidden.checked, p_vision: vision.checked, p_key_url: url.value.trim(), p_key_hint: hint.value.trim(), p_sort: parseInt(sort.value, 10) || 100, p_failover: parseInt(fail.value, 10) || 100 };
        if (!comp) {
          try { await reload(() => rpc('admin_upsert_ai_provider', Object.assign(base_, { p_enabled: enabled.checked, p_validate_kind: val.value.trim(), p_adapter: adapter.value })), 'Provider saved'); close(); } catch (e) { err.textContent = CL.friendlyDbError(e.message); return true; }
          return;
        }
        const { v, headerErrors } = formValues(); const problems = CL.missingFields(v).concat(headerErrors);
        if (problems.length) { err.textContent = problems.join(' '); return true; }
        const cfg = CL.buildConfig(v);
        err.textContent = '';
        confirmSave(k, cfg, base_, enabled.checked, !!existing, close);
        return true;                                                         // the provider dialog stays open until the confirmation is accepted
      };
      modal(existing ? `Edit ${f.provider}` : 'Add provider', h('div', {},
        existing ? null : h('div', { class: 'field' }, h('label', {}, 'Start from'), preset),
        h('div', { class: 'field' }, h('label', {}, 'Adapter type'), adapter),
        h('div', { class: 'field' }, h('label', {}, 'Provider key (no spaces; cannot change later)'), key),
        h('div', { class: 'field' }, h('label', {}, 'Display name'), title),
        compatSection,
        h('div', { class: 'field' }, h('label', {}, 'Where to get a key (link)'), url),
        h('div', { class: 'field' }, h('label', {}, 'Key hint'), hint), keyCheckRow,
        h('div', { class: 'field' }, h('label', {}, vision, ' Understands images (a single model can still be marked Text only)')),
        h('div', { class: 'field' }, h('label', {}, enabled, ' Enabled')),
        h('div', { class: 'field' }, h('label', {}, hidden, ' Hidden (kept in the catalogue, not offered to users)')),
        h('div', { class: 'field' }, h('label', {}, 'Order in Settings / order tried (smaller first)'), h('div', { class: 'row' }, sort, fail)), err), [
        { label: 'Cancel', run: (cl) => cl() },
        { label: 'Save', cls: 'primary', run: save }]);

      function confirmSave(k, cfg, base_, isEnabled, isEdit, closeOuter) {
        // Part 80: a provider is published (enabled for users) only when a real connection check passed for exactly this configuration, or the admin accepts publishing without one.
        const verified = !!checkedSig && checkedSig === CL.configSignature(cfg);
        const accept = h('input', { type: 'checkbox', id: 'aip-publish-unchecked' });
        const gate = isEnabled && !verified ? h('div', { class: 'field', id: 'aip-gate' }, h('p', { class: 'hint', style: 'color:#e5a24c' }, 'No connection check has passed for this configuration in this dialog. Unless you tick the box below, it is saved DISABLED (not offered to users).'), h('label', {}, accept, ' Publish to users without a passing check')) : null;
        const lines = [['Provider', `${base_.p_title} (${k})`], ['Base URL', cfg.base_url], ['Authentication', cfg.auth_scheme === 'header' ? `Header ${cfg.auth_header}` : 'Bearer token'],
          ['Model list', cfg.models_path ? cfg.models_path : 'none'], ['Status', (isEnabled ? 'Enabled' : 'Disabled') + (base_.p_hidden ? ', hidden' : '')], ['Checked', verified ? 'Yes — a connection check passed' : 'No']];
        modal(isEdit ? `Save changes to ${k}?` : `Add ${k}?`, h('div', {},
          h('table', { class: 'inner-table' }, h('tbody', {}, lines.map(([a, b]) => h('tr', {}, h('th', {}, a), h('td', {}, String(b)))))),
          h('p', { class: 'hint' }, 'Only these settings are saved to the catalogue. No API key is stored: users keep their own keys on their computers. Saving may change what users see after their next catalogue refresh.'),
          gate, h('p', { class: 'hint', id: 'aip-confirm-err', style: 'color:#e5686b' })), [
          { label: 'Back', run: (cl) => cl() },
          { label: isEdit ? 'Save changes' : 'Add provider', cls: 'primary', run: async (cl) => {
            const box = document.getElementById('aip-confirm-err');
            try {
              const pub = CL.publishEnabled(isEnabled, checkedSig, cfg, accept.checked);
              const r = await rpc('admin_upsert_ai_openai_provider', Object.assign({}, base_, { p_config: cfg, p_enabled: pub }));
              applyCatalog(r); toast(isEnabled && !pub ? 'Provider saved disabled (not checked)' : 'Provider saved'); cl(); closeOuter();
            } catch (e) { if (box) box.textContent = CL.friendlyDbError(e.message); return true; }
          } }]);
      }
    }

    // ------------------------------------------------------------------ add / edit one model (a compatible provider also gets the Text only switch)
    function modelModal(prov, existing) {
      const m = existing || { id: '', label: '', enabled: true, sort_order: ((prov.models || []).length + 1) * 10, text_only: true };
      const comp = CL.isCompat(prov);
      const id = h('input', { id: 'aim-id', class: 'input', value: m.id }), label = h('input', { id: 'aim-label', class: 'input', value: m.label }), sort = h('input', { id: 'aim-sort', class: 'input', value: m.sort_order });
      const textOnly = h('input', { type: 'checkbox', id: 'aim-textonly' }); textOnly.checked = m.text_only !== false && (comp ? true : false);
      if (comp && existing) textOnly.checked = !!existing.text_only;
      if (existing) id.disabled = true;
      const err = h('p', { class: 'hint', style: 'color:#e5686b' });
      modal(existing ? `Edit model ${m.id}` : `Add model to ${prov.provider}`, h('div', {},
        h('div', { class: 'field' }, h('label', {}, 'Model ID sent to the provider (cannot change later)'), id),
        h('div', { class: 'field' }, h('label', {}, 'Name users see'), label),
        h('div', { class: 'field' }, h('label', {}, 'Order (smaller first)'), sort),
        comp ? h('div', { class: 'field' }, h('label', {}, textOnly, ' Text only (never sent images). Untick only for a model you know reads images; “Test Selected Model” with an image can confirm it.')) : null, err), [
        { label: 'Cancel', run: (c) => c() },
        { label: 'Save', cls: 'primary', run: async (c) => {
          if (!id.value.trim() || !label.value.trim()) { err.textContent = 'Enter the model ID and the name.'; return true; }
          if (!existing && (prov.models || []).some((x) => x.id === id.value.trim())) { err.textContent = `${id.value.trim()} already exists in ${prov.provider}. Use Edit on that model; nothing was changed.`; return true; }
          if (!existing && PL.isRemovedModelId(removed, prov.provider, id.value)) { err.textContent = `${id.value.trim()} was removed earlier. Restore it from Removed Providers & Models instead of adding it again; nothing was changed.`; return true; }
          try {
            let r = await rpc('admin_upsert_ai_model', { p_provider: prov.provider, p_model: id.value.trim(), p_label: label.value.trim(), p_enabled: m.enabled !== false, p_sort: parseInt(sort.value, 10) || 100 });
            if (comp && (!existing || !!existing.text_only !== textOnly.checked)) r = await rpc('admin_set_ai_model_text_only', { p_provider: prov.provider, p_model: id.value.trim(), p_text_only: textOnly.checked });
            applyCatalog(r); toast('Model saved'); c();
          } catch (e) { err.textContent = CL.friendlyDbError(e.message); return true; }
        } }]);
    }

    // ------------------------------------------------------------------ Model Import: fetch ids from the provider, search, select, add (insert-only)
    function importModal(start) {
      const providers = compatProviders();
      if (!providers.length) { modal('Import models', h('p', {}, 'There is no OpenAI-compatible provider yet. Add one first (Add provider → OpenAI-Compatible), then import its models.'), [{ label: 'Close', run: (c) => c() }]); return; }
      const pick = sel('imp-provider', providers.map((p) => [p.provider, `${p.title} (${p.provider})`]), (start && providers.some((p) => p.provider === start.provider)) ? start.provider : providers[0].provider);
      let rows = [], query = '', fetched = false;
      const prov = () => list.find((p) => p.provider === pick.value);
      const stateIds = () => ({ ex: ((prov() || {}).models || []).map((m) => m.id), rm: (removed.models || []).filter((m) => m.provider === pick.value).map((m) => m.id) });
      const replan = () => { const { ex, rm } = stateIds(); rows = rows.map((r) => Object.assign(r, { state: ex.includes(r.id) ? 'exists' : rm.includes(r.id) ? 'removed' : 'new' })); };
      const panel = bridgePanel();
      const apiKey = h('input', { class: 'input', id: 'imp-key', type: 'password', autocomplete: 'new-password', spellcheck: 'false', placeholder: 'API key (used once to list models; not saved)', 'aria-label': 'API key' });
      const status = h('p', { class: 'hint', id: 'imp-status', 'aria-live': 'polite' });
      const search = h('input', { class: 'input', id: 'imp-search', placeholder: 'Search model IDs…', 'aria-label': 'Search models' });
      const listBox = h('div', { id: 'imp-list', class: 'compat-model-list', style: 'max-height:300px;overflow:auto;margin:6px 0' });
      const countEl = h('span', { class: 'hint', id: 'imp-count' });
      const startOrder = h('input', { class: 'input', id: 'imp-order', style: 'width:90px' });
      const turnOn = h('input', { type: 'checkbox', id: 'imp-enabled' }); turnOn.checked = true;
      const bulk = sel('imp-bulk', [['text', 'Text only'], ['vision', 'Can read images']], 'text');
      const customId = h('input', { class: 'input', id: 'imp-custom-id', placeholder: 'Model ID', 'aria-label': 'Custom model ID' }), customLabel = h('input', { class: 'input', id: 'imp-custom-label', placeholder: 'Name users see (optional)', 'aria-label': 'Custom model name' });
      const fetchBtn = h('button', { class: 'btn small primary', type: 'button', id: 'imp-fetch' }, 'Fetch Models');
      const addBtn = h('button', { class: 'btn small', type: 'button', id: 'imp-custom-add' }, 'Add to list');
      const resetOrder = () => { startOrder.value = String((((prov() || {}).models || []).length + 1) * 10); };

      const shown = () => CL.filterModels(rows, query);
      const selectedRows = () => rows.filter((r) => r.selected && r.state === 'new');
      function drawList() {
        replan();
        const all = shown(), vis = all.slice(0, 300);
        countEl.textContent = `${rows.length} listed · ${selectedRows().length} selected` + (all.length > vis.length ? ` · showing the first ${vis.length} of ${all.length} matches` : '');
        if (!rows.length) { listBox.replaceChildren(h('p', { class: 'hint' }, fetched ? 'The provider returned no models.' : 'Fetch the list, or add a model ID by hand below.')); return; }
        if (!vis.length) { listBox.replaceChildren(h('p', { class: 'hint' }, 'No model matches the search.')); return; }
        listBox.replaceChildren(h('table', { class: 'inner-table' }, h('thead', {}, h('tr', {}, ['', 'Model ID', 'Name users see', 'Images', ''].map((x) => h('th', {}, x)))), h('tbody', {}, vis.map((r) => {
          const isNew = r.state === 'new';
          const cb = h('input', { type: 'checkbox', 'aria-label': 'Select ' + r.id, disabled: !isNew, onchange: () => { r.selected = cb.checked; countEl.textContent = `${rows.length} listed · ${selectedRows().length} selected`; } }); cb.checked = !!r.selected && isNew;
          const lab = h('input', { class: 'input', value: r.label, disabled: !isNew, 'aria-label': 'Name for ' + r.id, oninput: (e) => { r.label = e.target.value; } });
          const vs = sel('', [['text', 'Text only'], ['vision', 'Can read images']], r.text_only ? 'text' : 'vision'); vs.disabled = !isNew; vs.setAttribute('aria-label', 'Image support for ' + r.id); vs.addEventListener('change', () => { r.text_only = vs.value === 'text'; });
          return h('tr', { 'data-model-id': r.id }, h('td', {}, cb), h('td', {}, h('code', {}, r.id), h('div', { class: 'hint' }, r.custom ? 'Added by hand · not verified' : CL.visionNote(r.hint))), h('td', {}, lab), h('td', {}, vs),
            h('td', {}, r.state === 'exists' ? h('span', { class: 'badge', title: 'Already in this provider’s catalogue; import leaves it unchanged' }, 'Already added') : r.state === 'removed' ? h('span', { class: 'badge suspended', title: 'Removed earlier: restore it from Removed Providers & Models' }, 'Removed earlier') : null));
        }))));
      }
      search.addEventListener('input', () => { query = search.value; drawList(); });
      pick.addEventListener('change', () => { rows = []; fetched = false; status.textContent = ''; resetOrder(); syncFetch(); drawList(); });
      function syncFetch() { const p = prov(); const none = p && p.compat && p.compat.models_path === ''; fetchBtn.disabled = !!none; if (none) status.textContent = 'This provider has no models endpoint configured, so its models cannot be listed. Add model IDs by hand below.'; }

      fetchBtn.addEventListener('click', async () => {
        const p = prov(); if (!p || !p.compat) { status.style.color = colorOf(false); status.textContent = 'This provider has no saved OpenAI-compatible settings.'; return; }
        if (!apiKey.value.trim()) { status.style.color = colorOf(false); status.textContent = 'Enter the API key first. It is used once and not saved.'; return; }
        panel.ensure(); fetchBtn.disabled = true; fetchBtn.textContent = 'Fetching…'; status.style.color = ''; status.textContent = 'Asking the provider for its models…';
        try {
          const r = await bridge.run('models', p.compat, apiKey.value.trim());
          if (!r.ok) { const ex = CL.explainFailure(r); status.style.color = colorOf(false); status.textContent = `✗ ${ex.category}: ${ex.advice}`; return; }
          const keepCustom = rows.filter((x) => x.custom && !r.models.some((m) => m.id === x.id));
          const { ex, rm } = stateIds();
          rows = CL.planImport(r.models, ex, rm).map((x) => Object.assign(x, { selected: false, label: x.id, text_only: CL.defaultTextOnly(x.hint) })).concat(keepCustom);
          fetched = true; status.style.color = colorOf(true); status.textContent = `✓ ${r.count} model${r.count === 1 ? '' : 's'} returned by the provider.`; drawList();
        } finally { fetchBtn.textContent = 'Fetch Models'; syncFetch(); fetchBtn.disabled = !!(prov() && prov().compat && prov().compat.models_path === ''); }
      });
      addBtn.addEventListener('click', () => {
        const idv = customId.value.trim();
        if (!CL.validModelId(idv)) { status.style.color = colorOf(false); status.textContent = 'A model ID has 1–120 characters and no spaces.'; return; }
        const { ex, rm } = stateIds();
        if (ex.includes(idv)) { status.style.color = '#e5a24c'; status.textContent = `${idv} already exists in ${pick.value}; it is left unchanged.`; return; }
        if (rm.includes(idv)) { status.style.color = '#e5a24c'; status.textContent = `${idv} was removed earlier: restore it from Removed Providers & Models instead.`; return; }
        if (rows.some((r) => r.id === idv)) { status.style.color = '#e5a24c'; status.textContent = `${idv} is already in the list below.`; return; }
        rows.unshift({ id: idv, owned_by: '', hint: null, state: 'new', custom: true, selected: true, label: (customLabel.value.trim() || idv).slice(0, 80), text_only: true });
        customId.value = ''; customLabel.value = ''; status.style.color = ''; status.textContent = `${idv} added to the list (selected).`; drawList();
      });
      const setSel = (fn) => { for (const r of shown()) if (r.state === 'new') fn(r); drawList(); };
      resetOrder(); syncFetch(); drawList();

      modal('Import models', h('div', { id: 'imp-body' },
        h('p', { class: 'hint' }, 'Fetch the model IDs a provider offers, tick the ones to add and press “Add selected models”. Models that already exist are never overwritten. Image support is never guessed from a model’s name: unless the provider itself reports it, a model is added as Text only; change it per model if you know better.'),
        h('div', { class: 'field' }, h('label', {}, 'Provider'), pick), panel.el,
        h('div', { class: 'field' }, h('label', {}, 'API key (not saved)'), h('div', { class: 'row' }, apiKey, fetchBtn)), status,
        h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px;align-items:center' }, search, countEl),
        h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px;align-items:center' },
          h('button', { class: 'btn small', type: 'button', id: 'imp-sel-all', onclick: () => setSel((r) => { r.selected = true; }) }, 'Select all shown'),
          h('button', { class: 'btn small', type: 'button', id: 'imp-sel-none', onclick: () => setSel((r) => { r.selected = false; }) }, 'Clear selection'),
          h('span', { class: 'hint' }, 'Set selected to'), bulk, h('button', { class: 'btn small', type: 'button', id: 'imp-bulk-apply', onclick: () => { selectedRows().forEach((r) => { r.text_only = bulk.value === 'text'; }); drawList(); } }, 'Apply')),
        listBox,
        h('div', { class: 'field' }, h('label', {}, 'Add a model ID by hand'), h('div', { class: 'row' }, customId, customLabel, addBtn)),
        h('div', { class: 'row', style: 'flex-wrap:wrap;gap:12px;align-items:center' }, h('label', { class: 'hint' }, 'First order number ', startOrder), h('label', { class: 'hint' }, turnOn, ' Turn imported models on'))), [
        { label: 'Close', run: (c) => c() },
        { label: 'Add selected models', cls: 'primary', run: async () => {
          const chosen = selectedRows();
          if (!chosen.length) { status.style.color = colorOf(false); status.textContent = 'Tick at least one new model first.'; return true; }
          const payload = CL.buildImportPayload(chosen.map((r) => Object.assign({}, r, { enabled: turnOn.checked })), startOrder.value);
          modal(`Add ${payload.length} model${payload.length === 1 ? '' : 's'} to ${pick.value}?`, h('div', {},
            h('p', {}, `${payload.length} new model${payload.length === 1 ? '' : 's'} will be added (${turnOn.checked ? 'turned on' : 'turned off'}; ${payload.filter((x) => x.text_only).length} as Text only). Existing models and their settings are not touched.`),
            h('p', { class: 'hint', id: 'imp-confirm-err', style: 'color:#e5686b' })), [
            { label: 'Back', run: (c) => c() },
            { label: 'Add models', cls: 'primary', run: async (c) => {
              try {
                const r = await rpc('admin_import_ai_models', { p_provider: pick.value, p_models: payload });
                applyCatalog(r); replan(); rows.forEach((x) => { if (x.state !== 'new') x.selected = false; });
                status.style.color = colorOf(true); status.textContent = '✓ ' + CL.importSummary(r); toast(CL.importSummary(r)); drawList(); c();
              } catch (e) { const b = document.getElementById('imp-confirm-err'); if (b) b.textContent = CL.friendlyDbError(e.message); return true; }
            } }]);
          return true;
        } }]);
    }

    function uploadModal(prov) {
      const pkgIn = h('input', { type: 'file', id: 'aipk-file', accept: '.mzprovider,.zip' }), repIn = h('input', { type: 'file', id: 'aipk-report', accept: '.json' });
      const note = h('div', { id: 'aipk-checks' }), title = h('input', { id: 'aipk-title', class: 'input', placeholder: 'Display title, e.g. Gemini adapter' });
      let state = { buf: null, sha: '', report: null, problems: ['Choose the package and its report.'] };
      const show = () => { note.replaceChildren(...state.problems.map((x) => h('p', { class: 'hint', style: 'color:#e5686b' }, '✗ ' + x)), state.problems.length ? null : h('p', { class: 'hint', style: 'color:#4caf7d' }, '✓ The package and its report belong together and both passed.')); };
      const recompute = async () => {
        const pf = pkgIn.files[0], rf = repIn.files[0];
        state = { buf: null, sha: '', report: null, problems: [] };
        if (pf) { state.buf = await pf.arrayBuffer(); state.sha = await PL.sha256Hex(state.buf); }
        if (rf) { const pr = PL.parseReport(await rf.text()); if (pr.ok) state.report = pr.report; else state.problems.push(...pr.errors); }
        if (!state.problems.length) state.problems = PL.checkUpload({ provider: prov.provider, size: pf ? pf.size : 0, sha: state.sha, report: state.report });
        if (state.report && !title.value) title.value = state.report.title || '';
        show();
      };
      pkgIn.addEventListener('change', recompute); repIn.addEventListener('change', recompute); show();
      modal(`Upload package for ${prov.provider}`, h('div', {},
        h('p', { class: 'hint' }, 'Build and check the package on your computer first:  python3 scripts/provider_pkg.py pack <folder> out.mzprovider  then  … check out.mzprovider --sign (the signing key comes from your secret store, never from a file). That writes out.mzprovider.report.json with the publisher signature; the app refuses a package that is not signed by a trusted key. The report is an attestation from that tool; every user’s app validates the package again before installing it.'),
        h('div', { class: 'field' }, h('label', {}, 'Package (.mzprovider)'), pkgIn), h('div', { class: 'field' }, h('label', {}, 'Report (.json)'), repIn),
        h('div', { class: 'field' }, h('label', {}, 'Display title'), title), note), [
        { label: 'Cancel', run: (c) => c() },
        { label: 'Upload', cls: 'primary', run: async (c) => {
          if (state.problems.length || !state.buf) { toast(state.problems[0] || 'Choose the files first.', true); return true; }
          const path = PL.storagePath(prov.provider, state.sha);
          const up = await bucket().upload(path, state.buf, { contentType: 'application/zip', upsert: true });
          if (up.error) { toast('Upload failed: ' + up.error.message, true); return true; }
          try {
            await reload(() => rpc('admin_register_ai_package', { p_provider: prov.provider, p_title: title.value.trim() || state.report.title, p_storage_path: path, p_sha256: state.sha, p_size: state.buf.byteLength, p_validation: state.report.validation, p_signature: state.report.signature }), 'Package registered');
            const row = list.find((x) => x.provider === prov.provider);
            const k = row && (row.packages || []).find((x) => x.sha256 === state.sha);
            if (k) await reload(() => rpc('admin_record_ai_package_test', { p_id: k.id, p_report: state.report.test }), 'Test report recorded - you can publish it now');
            c();
          } catch (e) { return true; }
        } }]);
    }

    function packageRows(prov) {
      return (prov.packages || []).map((k) => h('tr', { 'data-package': k.id },
        h('td', {}, h('b', {}, k.title), ' ', k.version ? h('span', { class: 'badge' }, 'v' + k.version) : h('span', { class: 'hint' }, 'no version'), ' ', h('code', {}, k.sha256.slice(0, 12)), ' ', h('span', { class: 'hint' }, PL.fmtSize(k.size) + (k.signed ? ' · signed by ' + (k.signer || '?') : ' · NOT signed'))), h('td', {}, PL.statusLabel(k.status)), h('td', {}, fmtShort(k.created_at)),
        h('td', { class: 'actions' },
          PL.canPublish(k) ? h('button', { class: 'btn small primary', 'data-act': 'publish', onclick: () => confirmBox(`Publish ${k.title}?`, 'Users are offered this package the next time they check; nobody’s installed copy changes until they press Update. The previous published package is replaced.', 'Publish', async () => { await reload(() => rpc('admin_publish_ai_package', { p_id: k.id }), 'Published'); }) }, 'Publish') : null,
          PL.canRetire(k) ? h('button', { class: 'btn small', 'data-act': 'retire', onclick: () => reload(() => rpc('admin_retire_ai_package', { p_id: k.id }), 'Retired') }, 'Retire') : null,
          PL.canDeletePackage(k) ? h('button', { class: 'btn small danger', 'data-act': 'delpkg', onclick: () => confirmBox('Delete this package?', 'The file is removed from storage. Users who already installed it keep their copy.', 'Delete', async () => {
            const r = await act(() => rpc('admin_delete_ai_package', { p_id: k.id }), 'Deleted'); if (r && r.storage_path) { try { await bucket().remove([r.storage_path]); } catch (e) { /* the row is gone; an orphaned file is harmless */ } } list = r.catalog || list; draw(); }) }, 'Delete') : null)));
    }

    // ---- Removed Providers & Models: two views (providers / models), search, and Restore behind a confirmation. Restoring changes no setting: the row is
    // un-archived in place (same key, same On/Off, same order, same packages) and an existing active item is never overwritten.
    function restoreProviderDialog(p) {
      const plan = PL.restoreProviderPlan(p);
      modal(`Restore ${p.provider}?`, h('div', { id: 'ai-restore-confirm' },
        h('p', {}, `${p.title} (${p.provider}) returns to the provider list with its previous settings (${PL.originalStatus(p)}), order and packages.`),
        h('p', {}, plan.back.length ? `${plan.back.length} model(s) removed together with it come back: ${plan.back.join(', ')}.` : 'It has no models that were removed together with it.'),
        plan.stay.length ? h('p', { class: 'hint' }, `${plan.stay.length} model(s) that were removed on their own stay in Removed Models: ${plan.stay.join(', ')}.`) : null,
        h('p', { class: 'hint' }, 'Nothing active is overwritten. Safe to repeat.')), [
        { label: 'Cancel', run: (c) => c() },
        { label: 'Restore', cls: 'primary', run: async (c) => {
          try { const r = await act(() => rpc('admin_restore_ai_provider', { p_key: p.provider }), null); list = r.catalog || list; if (r.removed) removed = r.removed; toast(r.already_active ? `${p.provider} was already active - nothing changed` : `${p.provider} restored`); c(); draw(); } catch (e) { return true; }
        } }]);
    }
    function restoreModelDialog(m) {
      modal(`Restore model ${m.id}?`, h('div', { id: 'ai-restore-confirm' },
        h('p', {}, `${m.label} (${m.id}) returns to ${m.provider_title} with its previous settings (${PL.originalStatus(m)}).`),
        h('p', {}, `The provider ${m.provider} is not changed.`), h('p', { class: 'hint' }, 'Nothing active is overwritten. Safe to repeat.')), [
        { label: 'Cancel', run: (c) => c() },
        { label: 'Restore', cls: 'primary', run: async (c) => {
          try { const r = await act(() => rpc('admin_restore_ai_model', { p_provider: m.provider, p_model: m.id }), null); list = r.catalog || list; if (r.removed) removed = r.removed; toast(r.already_active ? `${m.id} was already active - nothing changed` : `${m.id} restored`); c(); draw(); } catch (e) { return true; }
        } }]);
    }
    // V5 Part 27: permanent Delete from the Removed list (migration 0046). Typed gate = the provider key / model id; Cancel is the default focus; Esc / click outside only close.
    // The server refuses anything that is not in the archive. Package files of a deleted provider are removed from storage afterwards (a failure only leaves unused files).
    function purgeDialog(kind, item) {
      const isP = kind === 'provider', word = isP ? item.provider : item.id, plan = isP ? PL.purgeProviderPlan(item) : null;
      const typed = h('input', { type: 'text', id: 'ai-purge-typed', class: 'input', style: 'width:100%', autocomplete: 'off', placeholder: 'Type ' + word + ' to enable the button' });
      const gateOk = () => PL.purgeWordOk(word, typed.value);
      const what = isP
        ? `${item.title} (${item.provider}) will be deleted for good, together with ${plural(plan.models, 'removed model', 'removed models')}${plan.models ? ' (' + plan.ids.join(', ') + ')' : ''}, ${plan.packages ? plural(plan.packages, 'package', 'packages') + ' and their files in storage, ' : ''}its force-update history and its On/Off switches.`
        : `${item.label} (${item.id}) of ${item.provider} will be deleted for good, with its On/Off switch.`;
      const closeDlg = modal(isP ? `Delete ${item.provider} permanently?` : `Delete model ${item.id} permanently?`, h('div', { id: 'ai-purge-confirm' },
        h('p', { class: 'warn', id: 'ai-purge-warning' }, 'Warning: this cannot be undone. It cannot be restored afterwards.'),
        h('p', {}, what),
        h('p', { class: 'hint' }, 'Not touched: users’ API keys and preferences, packages already installed on users’ computers, and every active provider and model. The same key can be added again later as a new one.'),
        h('div', { class: 'field' }, h('label', {}, 'Type ', h('b', {}, word), ' to confirm'), typed)), [
        { label: 'Cancel', id: 'ai-purge-cancel', run: (c) => c() },
        { label: 'Delete permanently', id: 'ai-purge-go', cls: 'danger', disabled: true, run: async (c) => {
          if (!gateOk()) return true;                                     // never act without the word, whatever enabled the button
          let r;
          try { r = await rpc(isP ? 'admin_purge_removed_ai_provider' : 'admin_purge_removed_ai_model', isP ? { p_key: item.provider } : { p_provider: item.provider, p_model: item.id }); }
          catch (e) { toast(/could not find the function|schema cache/i.test(e.message) ? 'Permanent delete needs migration 0046 on the server' : e.message, true); return true; }
          list = r.catalog || list; if (r.removed) removed = r.removed;
          let note = '';
          const paths = (r.storage_paths || []).filter(Boolean);
          if (paths.length) { let bad = false; try { const x = await bucket().remove(paths); bad = !!(x && x.error); } catch (e) { bad = true; } if (bad) note = ' (some package files could not be removed from storage; nothing reads them)'; }
          toast(`${word} deleted permanently${note}`); c(); draw();
        } }]);
      const go = document.getElementById('ai-purge-go');
      typed.addEventListener('input', () => { go.disabled = !gateOk(); });
      typed.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (gateOk() && !go.disabled) go.click(); } });
      setTimeout(() => { const c = document.getElementById('ai-purge-cancel'); if (c) c.focus(); }, 60);
      return closeDlg;
    }
    function removedPanel() {
      const body = h('div', { id: 'ai-removed-body' });
      const tabBtn = (key, label, n) => h('button', { class: 'btn small' + (rmTab === key ? ' primary' : ''), id: 'ai-rm-tab-' + key, 'data-rm-tab': key, onclick: () => { rmTab = key; drawBody(); syncTabs(); } }, `${label} (${n})`);
      const tabs = h('div', { class: 'row', style: 'gap:6px' });
      const syncTabs = () => tabs.replaceChildren(tabBtn('providers', 'Removed Providers', (removed.providers || []).length), tabBtn('models', 'Removed Models', (removed.models || []).length));
      const search = h('input', { id: 'ai-rm-search', class: 'input', placeholder: 'Search name, key or model ID', value: rmQuery, style: 'max-width:260px', oninput: (e) => { rmQuery = e.target.value; drawBody(); } });
      const empty = (t) => h('p', { class: 'hint', id: 'ai-rm-empty' }, t);
      function drawBody() {
        if (!archiveReady) return body.replaceChildren(h('p', { class: 'warn', id: 'ai-rm-needs-0026' }, 'The server does not have migration 0019 yet, so removed items cannot be listed. Remove buttons are switched off until it is applied.'));
        if (rmTab === 'providers') {
          const rows = PL.filterRemoved(removed.providers, rmQuery);
          body.replaceChildren(rows.length ? h('div', { class: 'tablewrap' }, h('table', { id: 'ai-removed-providers' }, h('thead', {}, h('tr', {}, ['Provider', 'Key', 'Models kept', 'Original status', 'Removed', ''].map((x) => h('th', {}, x)))),
            h('tbody', {}, rows.map((p) => h('tr', { 'data-removed-provider': p.provider },
              h('td', {}, h('b', {}, p.title), p.hidden ? h('span', { class: 'badge', style: 'margin-left:6px' }, 'Hidden') : null), h('td', {}, h('code', {}, p.provider)),
              h('td', { title: (p.models || []).map((m) => m.id).join(', ') }, String((p.models || []).length)),
              h('td', {}, h('span', { class: 'badge' + (p.enabled ? ' ok' : '') }, PL.originalStatus(p))), h('td', {}, fmtShort(p.archived_at)),
              h('td', { class: 'actions' }, h('button', { class: 'btn small primary', 'data-act': 'restore-provider', onclick: () => restoreProviderDialog(p) }, 'Restore'), ' ', h('button', { class: 'btn small danger', 'data-act': 'purge-provider', title: 'Delete permanently (cannot be restored)', onclick: () => purgeDialog('provider', p) }, 'Delete'))))))) : empty((removed.providers || []).length ? 'No removed provider matches the search.' : 'No removed providers.'));
        } else {
          const rows = PL.filterRemoved(removed.models, rmQuery);
          body.replaceChildren(rows.length ? h('div', { class: 'tablewrap' }, h('table', { id: 'ai-removed-models' }, h('thead', {}, h('tr', {}, ['Model', 'Model ID', 'Provider', 'Original status', 'Removed', ''].map((x) => h('th', {}, x)))),
            h('tbody', {}, rows.map((m) => { const why = PL.restoreModelBlocked(m); return h('tr', { 'data-removed-model': m.id, 'data-provider': m.provider },
              h('td', {}, h('b', {}, m.label)), h('td', {}, h('code', {}, m.id)),
              h('td', {}, m.provider_title, ' ', h('code', {}, m.provider), m.provider_archived ? h('span', { class: 'badge suspended', style: 'margin-left:6px' }, 'Provider removed') : null),
              h('td', {}, h('span', { class: 'badge' + (m.enabled ? ' ok' : '') }, PL.originalStatus(m))), h('td', {}, fmtShort(m.archived_at)),
              h('td', { class: 'actions' }, h('button', { class: 'btn small primary', 'data-act': 'restore-model', disabled: !!why, title: why || 'Restore only this model', onclick: () => restoreModelDialog(m) }, 'Restore'), ' ', h('button', { class: 'btn small danger', 'data-act': 'purge-model', title: 'Delete permanently (cannot be restored)', onclick: () => purgeDialog('model', m) }, 'Delete'))); })))) : empty((removed.models || []).length ? 'No removed model matches the search.' : 'No removed models.'));
        }
      }
      syncTabs(); drawBody();
      return h('div', { id: 'ai-removed' }, h('div', { class: 'toolbar' }, h('h3', {}, 'Removed Providers & Models'), search),
        h('p', { class: 'hint' }, 'Removing a provider or model never deletes it: it is kept here with its settings, models and packages, and can be restored at any time. Models that were removed together with a provider come back with it; models removed on their own are restored one by one. Delete removes an item for good and needs you to type its key.'),
        tabs, body);
    }

    function draw() {
      if (!list.some((x) => x.provider === picked)) picked = list.length ? list[0].provider : null;
      const side = h('nav', { id: 'ai-list', class: 'card', 'aria-label': 'Providers' }, list.map((p) => h('button', { type: 'button', 'data-pick': p.provider, class: p.provider === picked ? 'on' : '', 'aria-current': p.provider === picked ? 'true' : null, onclick: () => { picked = p.provider; draw(); } },
        h('i', { class: 'ai-dot' + (p.enabled ? ' live' : ''), title: p.enabled ? 'On' : 'Off' }), h('b', {}, p.title), h('small', {}, `${(p.models || []).length} model${(p.models || []).length === 1 ? '' : 's'}`))));
      const bodies = [];
      for (const p of list) {
        const trs = [];
        const sw = (on, fn, label) => h('button', { class: 'btn small' + (on ? '' : ' danger'), onclick: fn }, on ? 'On' : 'Off');
        trs.push(h('tr', { class: 'prov', 'data-provider': p.provider },
          h('td', {}, h('b', {}, p.title), ' ', h('code', {}, p.provider), p.hidden ? h('span', { class: 'badge', style: 'margin-left:6px' }, 'Hidden') : null, ' ', h('span', { class: 'badge' + (CL.isCompat(p) ? ' ok' : ''), 'data-adapter': p.adapter, style: 'margin-left:6px' }, CL.adapterLabel(p.adapter))),
          h('td', {}, 'Provider'),
          h('td', {}, sw(p.enabled, () => {
            const go = () => reload(() => rpc('admin_set_ai_provider_enabled', { p_key: p.provider, p_enabled: !p.enabled }), `${p.provider} turned ${p.enabled ? 'off' : 'on'}`);
            if (p.enabled) confirmBox(`Turn off ${p.provider}?`, 'It disappears from Meta Generator for every user and is skipped during generation. Their keys and installed packages are not touched.', 'Turn off', go); else go();
          })),
          h('td', { class: 'actions' }, h('button', { class: 'btn small', 'data-act': 'edit', onclick: () => providerModal(p) }, 'Edit'), h('button', { class: 'btn small', 'data-act': 'addmodel', onclick: () => modelModal(p) }, '+ Model'),
            CL.isCompat(p) ? h('button', { class: 'btn small primary', 'data-act': 'import-models', title: 'Fetch this provider’s model list and add models to the catalogue', onclick: () => importModal(p) }, 'Import models')
              : p.adapter === 'package' ? h('button', { class: 'btn small', 'data-act': 'upload', onclick: () => uploadModal(p) }, 'Upload package') : null,
            (() => { const why = PL.forceProviderBlocked(p); return h('button', { class: 'btn small danger', 'data-act': 'force-provider', disabled: !!why, title: why || 'Push the published package to every device now', onclick: () => forceModal('provider', p) }, 'Force Update'); })(),
            h('button', { class: 'btn small danger', 'data-act': 'delete', disabled: !archiveReady, title: archiveReady ? 'Move to Removed Providers & Models (restorable at any time)' : 'Needs migration 0019 (Removed Providers & Models)',
              onclick: () => confirmBox(`Remove ${p.provider}?`, 'It is moved to Removed Providers & Models, with all its models, settings and packages kept. Users no longer see it. Nothing is deleted: you can restore it at any time. Saved keys stay on users’ computers.', 'Remove', async () => {
                const r = await act(() => rpc('admin_archive_ai_provider', { p_key: p.provider }), 'Provider moved to Removed Providers & Models'); list = r.catalog || list; if (r.removed) removed = r.removed; draw(); }) }, 'Remove'))));
        for (const m of p.models || []) trs.push(h('tr', { 'data-provider': p.provider, 'data-model': m.id },
          h('td', { style: 'padding-left:28px' }, m.label, ' ', h('code', {}, m.id), CL.isCompat(p) && m.text_only ? h('span', { class: 'badge', style: 'margin-left:6px', title: 'Never sent images' }, 'Text only') : null), h('td', {}, 'Model'),
          h('td', {}, p.enabled ? h('button', { class: 'btn small' + (m.enabled ? '' : ' danger'), onclick: () => reload(() => rpc('admin_set_ai_model_enabled', { p_provider: p.provider, p_model: m.id, p_enabled: !m.enabled }), `${m.id} turned ${m.enabled ? 'off' : 'on'}`) }, m.enabled ? 'On' : 'Off') : h('span', { class: 'hint' }, 'Provider off')),
          h('td', { class: 'actions' }, h('button', { class: 'btn small', 'data-act': 'editmodel', onclick: () => modelModal(p, m) }, 'Edit'), h('button', { class: 'btn small danger', 'data-act': 'force-model', title: 'Push this model definition to every device now', onclick: () => forceModal('model', p, m) }, 'Force Update'),
            h('button', { class: 'btn small danger', 'data-act': 'delmodel', disabled: !archiveReady, title: archiveReady ? 'Move to Removed Providers & Models (restorable at any time)' : 'Needs migration 0019 (Removed Providers & Models)',
              onclick: () => confirmBox(`Remove model ${m.id}?`, `Users can no longer choose it. It is moved to Removed Providers & Models, with its settings kept, and ${p.provider} stays as it is. You can restore it at any time.`, 'Remove', () => reload(() => rpc('admin_archive_ai_model', { p_provider: p.provider, p_model: m.id }), 'Model moved to Removed Providers & Models')) }, 'Remove'))));
        if ((p.packages || []).length) trs.push(h('tr', { 'data-provider': p.provider, class: 'pkgs' }, h('td', { colspan: 4, style: 'padding-left:28px' },
          h('table', { class: 'inner-table' }, h('thead', {}, h('tr', {}, ['Package', 'State', 'Added', ''].map((x) => h('th', {}, x)))), h('tbody', {}, packageRows(p))))));
        const info = (tab, rows) => h('tr', { class: 'ai-info', 'data-pane': tab }, h('td', { colspan: 4 }, h('dl', {}, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))));
        const c = p.compat || {};
        trs.push(info('overview', [['Status', p.enabled ? 'On' : 'Off'], ['Type', CL.adapterLabel(p.adapter)], ['Models on', `${(p.models || []).filter((m) => m.enabled).length} of ${(p.models || []).length}`], ['Visibility', p.hidden ? 'Hidden' : 'Shown']]));
        trs.push(info('connection', CL.isCompat(p) ? [['Base URL', c.base_url || 'Not set'], ['Authentication', c.auth_scheme === 'header' ? `Header ${c.auth_header}` : 'Bearer token'], ['Models endpoint', c.models_path || 'None']] : [['Connection', 'Handled by the provider’s own adapter. Use Edit to change its settings.']]));
        if (!(p.models || []).length) trs.push(info('models', [['Models', 'None yet. Use + Model to add one.']]));
        if (!(p.packages || []).length) trs.push(info('packages', [['Packages', 'No packages for this provider.']]));
        bodies.push(h('tbody', { hidden: p.provider !== picked }, trs));
      }
      const tabs = h('div', { class: 'seg', role: 'group', 'aria-label': 'Provider sections' }, [['overview', 'Overview'], ['models', 'Models'], ['connection', 'Connection'], ['packages', 'Packages']].map(([v, l]) => h('button', { type: 'button', class: v === ptab ? 'on' : '', 'data-ptab': v, onclick: () => { ptab = v; draw(); } }, l)));
      main.replaceChildren(h('div', { class: 'toolbar' }, h('h2', {}, 'API Configuration — Meta Generator'), h('button', { class: 'btn', id: 'ai-restore-defaults', onclick: restoreDefaults, title: 'Add back missing original default providers and models; existing ones are not changed' }, 'Restore Default Providers'), h('button', { class: 'btn', id: 'ai-import-models', onclick: () => importModal(null), title: 'Fetch model IDs from an OpenAI-compatible provider and add them' }, 'Import models'), h('button', { class: 'btn primary', id: 'ai-add-provider', onclick: () => providerModal(null) }, '+ Add provider')),
        h('p', { class: 'hint' }, 'This is the catalogue the app uses: the providers, their models, and which of them are on. The app reads it when it starts and on every heartbeat; a switched-off provider or model is hidden and skipped during generation. Each provider is Built-in (part of the app), OpenAI-Compatible (the app’s generic runtime; no package, only settings stored here) or a Downloaded Package (users download it from Settings → API Manager → Providers). Adobe Tracker’s Apify keys are not part of this page.'),
        h('div', { class: 'ai-split' }, side, h('div', { class: 'ai-detail' }, tabs, h('div', { class: 'tablewrap' }, h('table', { id: 'ai-rows', 'data-tab': ptab }, bodies)))),
        removedPanel(), jobsPanel());
    }
    draw();
  }

  // ------------------------------------------------------------ app version
  async function pageVersion(main) {
    const list = await rpc('admin_list_versions');
    const cur = list.find((v) => v.is_latest) || null;
    const badges = (v) => h('span', { class: 'badges' },
      v.is_latest ? h('span', { class: 'badge premium' }, 'Latest') : null,
      h('span', { class: 'badge' + (v.is_active ? ' ok' : ' suspended'), title: v.is_active ? 'Apps on this version keep running' : 'Apps on this version are forced to update' }, v.is_active ? 'Active' : 'Inactive'));
    const lines = (t) => (t || '').split('\n').map((x) => x.trim()).filter(Boolean);
    const notes = (title, t) => (lines(t).length ? h('div', { class: 'rel-col' }, h('h4', {}, title), h('ul', {}, lines(t).map((x) => h('li', {}, x)))) : null);
    const current = h('section', { class: 'card', id: 'ver-current' },
      cur ? [h('div', { class: 'card-head' }, h('div', { class: 'ver-big' }, h('span', { class: 'ver-no', id: 'ver-current-no' }, cur.version), badges(cur)),
          h('button', { class: 'btn small', 'data-act': 'edit-current', onclick: () => versionModal(cur) }, 'Edit')),
        h('p', { class: 'hint' }, 'Released ' + fmtDay(cur.released_at) + (cur.download_url ? '' : ' · no download link')),
        cur.update_title ? h('p', { class: 'rel-title' }, cur.update_title) : null,
        h('div', { class: 'rel-cols' }, notes('New features', cur.features), notes('Bug fixes', cur.bugfixes)),
        !cur.update_title && !lines(cur.features).length && !lines(cur.bugfixes).length ? h('p', { class: 'hint' }, 'No release notes yet.') : null]
      : [h('h3', {}, 'Current version'), h('p', { class: 'empty' }, 'No version is marked Latest yet. Add one: apps use it to tell users to update.')]);
    const rows = h('tbody', { id: 'ver-rows' }, list.map((v) => h('tr', { 'data-version': v.version },
      h('td', {}, h('strong', {}, v.version)), h('td', {}, badges(v)), h('td', { class: 'hint' }, fmtDay(v.released_at)),
      h('td', { style: 'white-space:normal;max-width:320px' }, v.update_title || '—'),
      h('td', { class: 'actions' },
        h('button', { class: 'btn small', 'data-act': 'edit', onclick: () => versionModal(v) }, 'Edit'),
        h('button', { class: 'btn small' + (v.is_active ? ' danger' : ''), 'data-act': 'toggle', onclick: async () => {
          await act(() => rpc('admin_set_version_active', { p_version: v.version, p_active: !v.is_active })); go('version');
        } }, v.is_active ? 'Deactivate' : 'Activate'),
        v.is_latest ? null : h('button', { class: 'btn small danger', 'data-act': 'delete', onclick: () => deleteVersionModal(v) }, 'Delete')))));
    main.replaceChildren(
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'App version'),
        h('p', { class: 'hint page-sub' }, 'One version is Latest and always Active. MetaZone checks its version on every heartbeat and before every batch: Active keeps running, Inactive is forced to update, with no “Later”.')),
        h('div', { class: 'ph-actions' }, h('button', { class: 'btn primary', id: 'btn-new-version', onclick: () => versionModal(null) }, 'Add version'))),
      current,
      h('section', { class: 'card flush', id: 'ver-all' }, h('h3', {}, 'All versions'),
        h('div', { class: 'tablewrap' }, h('table', {},
          h('thead', {}, h('tr', {}, ['Version', 'Status', 'Released', 'Update title', ''].map((x) => h('th', {}, x)))), rows))));
  }
  // Delete version: removes the version-control ROW only. The installer file at its download URL (Google Drive, GitHub, ...) is never touched.
  // The server refuses the Latest version, and a version people still run needs an explicit second confirmation (they would be told to update).
  function deleteVersionModal(v, force) {
    modal(force ? 'Delete a version still in use?' : 'Delete version', h('div', {},
      h('p', {}, 'Version: ', h('b', {}, v.version), v.download_url ? ' — ' + v.download_url : ''),
      h('p', {}, force ? 'Some accounts are still running this version. Deleting it makes it unregistered, so those accounts will be asked to update.' : 'Only this version-control record is removed. The installer file at its download link is NOT deleted.')),
    [{ label: 'Cancel', run: (c) => c() }, { label: force ? 'Delete anyway' : 'Delete version', cls: 'danger', run: async (c) => {
      try { await act(() => rpc('admin_delete_version', { p_version: v.version, p_force: !!force }), 'Version deleted'); }
      catch (e) {
        c();
        const m = /version_in_use:(\d+)/.exec(e.message || '');
        if (m) { toast(`${m[1]} account(s) still run ${v.version}`, true); deleteVersionModal(v, true); }
        return;
      }
      c(); go('version');
    } }]);
  }
  function versionModal(v) {
    const version = h('input', { type: 'text', id: 'ver-version', placeholder: 'v0.9.9.3', value: v ? v.version : '', disabled: !!v });
    const active = h('input', { type: 'checkbox', id: 'ver-active' }); active.checked = v ? v.is_active : true;
    const latest = h('input', { type: 'checkbox', id: 'ver-latest' }); latest.checked = v ? v.is_latest : false;
    const url = h('input', { type: 'url', id: 'ver-url', placeholder: 'https://…/MetaZone_Setup_0.9.9.6.exe  (direct installer link = in-app update)', value: v ? (v.download_url || '') : '' });
    const title = h('input', { type: 'text', id: 'ver-title', placeholder: 'What is new (short)', value: v ? (v.update_title || '') : '' });
    const features = h('textarea', { id: 'ver-features', placeholder: 'New features (one per line)' }, v ? (v.features || '') : '');
    const bugfixes = h('textarea', { id: 'ver-bugfixes', placeholder: 'Bug fixes (one per line)' }, v ? (v.bugfixes || '') : '');
    const notes = h('input', { type: 'text', id: 'ver-notes', placeholder: 'Internal notes (optional)', value: v ? (v.notes || '') : '' });
    modal(v ? `Edit ${v.version}` : 'Add version', h('div', {},
      h('div', { class: 'field' }, h('label', {}, 'Version'), version),
      h('div', { class: 'row' }, h('label', {}, active, ' Active'), h('label', {}, latest, ' Latest')),
      h('div', { class: 'field' }, h('label', {}, 'Download URL'), url,
        h('p', { class: 'hint' }, 'Must be an https link to the installer .exe itself. Redirects are followed. Google Drive “Anyone with the link” share links and Dropbox share links are converted automatically. A web page (GitHub release page, a Drive folder, a landing page) opens in the user’s browser instead of updating in-app.')),
      h('div', { class: 'field' }, h('label', {}, 'Update title'), title),
      h('div', { class: 'field' }, h('label', {}, 'Features'), features),
      h('div', { class: 'field' }, h('label', {}, 'Bug fixes'), bugfixes),
      h('div', { class: 'field' }, h('label', {}, 'Notes'), notes)),
    [{ label: 'Cancel', run: (c) => c() }, { label: 'Save', cls: 'primary', run: async (c) => {
      const ver = (v ? v.version : version.value).trim();
      if (!ver) { toast('Enter the version', true); return true; }
      if (latest.checked && !active.checked) { toast('A version marked Latest must also be Active', true); return true; }
      await act(() => rpc('admin_upsert_version', {
        p_version: ver, p_active: active.checked, p_latest: latest.checked,
        p_download_url: url.value.trim() || null, p_update_title: title.value.trim() || null,
        p_features: features.value.trim() || null, p_bugfixes: bugfixes.value.trim() || null,
        p_notes: notes.value.trim() || null,
      }), 'Version saved');
      c(); go('version');
    } }]);
  }

  // Phone layout: below 760px tables become cards (admin.css). Each cell needs its column title as data-label for that.
  function labelTables() {
    document.querySelectorAll('table').forEach((t) => {
      if (t.id === 'users-table') return;                    // the Users table has its own stacked layout
      const heads = [...t.querySelectorAll('th')].slice(0, 12).map((x) => x.textContent.trim());
      if (!heads.length) return;
      t.querySelectorAll('tr').forEach((tr) => [...tr.children].forEach((c, i) => { if (c.tagName === 'TD' && !c.dataset.label && heads[i]) c.dataset.label = heads[i]; }));
    });
  }
  new MutationObserver(labelTables).observe(document.body, { childList: true, subtree: true });

  // --------------------------------------------------------------- start
  sb.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') screenSignIn(); });
  boot();
})();