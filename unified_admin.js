/* MetaZone Admin -- Unified Library screen (Unified Search Part 9). Talks ONLY to the Part 8 RPCs (migration 0043: admin_unified_*) and to the settings RPCs of 0042,
   with the admin's OWN session. No service key exists in this site; every rule (validation, classification, limits, collisions, lifecycle) is decided by the
   database. This file shows, asks for confirmation and downloads. All dynamic text is rendered with textContent (through h()); never innerHTML.
   admin.js hands in its helpers (ctx) so the look and behaviour match the rest of the panel. Pure logic lives in unified_logic.js (window.MZ_UNIFIED). */
(() => {
  'use strict';
  const L = window.MZ_UNIFIED;
  const PS = L.LIMITS.pageSize;

  async function mount(main, ctx) {
    const { h, rpc, toast, modal, fmt, fmtShort } = ctx;
    const root = h('div', { id: 'uf-root', class: 'uf-root' });
    main.replaceChildren(root);

    let view = 'overview';                  // overview | review | contributors | import | history | settings
    let sub = null;                         // null | { type:'contributor'|'dataset', id, prev }
    let busy = false;
    let pending = 0;                        // candidates waiting for review (tab badge, nav badge)
    let settings = null;                    // last get_settings answer
    const ct = { q: '', offset: 0 };        // contributors list state
    const hs = { creator: '', offset: 0 };  // import history state
    const imp = freshImport();
    const ac = { status: 'pending', mode: 'decisions', q: '', offset: 0 };   // Access tab state
    let reqPending = 0;                     // access requests waiting (tab + nav badge)
    const bk = { scope: 'active', running: false, cancel: false, text: '' };
    let body = null; let seq = 0;           // seq: a slower, older load never paints over a newer screen

    // ---------------------------------------------------------------- small pieces
    const badge = (b) => h('span', { class: 'badge ' + (b.cls || '') }, b.text);
    const btn = (label, onclick, cls, extra) => h('button', { type: 'button', class: 'btn uf-act ' + (cls || ''), onclick, ...(extra || {}) }, label);
    const note = (text, cls) => h('p', { class: 'uf-note ' + (cls || '') }, text);
    const spin = (text) => h('div', { class: 'skel' }, h('span', { class: 'spin' }), text || 'Loading…');
    const kv = (k, v) => h('div', { class: 'uf-kv' }, h('span', {}, k), h('b', {}, v == null || v === '' ? '—' : v));
    const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
    const stat = (n, l, cls) => h('div', { class: 'stat ' + (cls || '') }, h('div', { class: 'n' }, n), h('div', { class: 'l' }, l));
    const tbl = (head, rows, id) => h('div', { class: 'tablewrap' }, h('table', id ? { id } : {}, h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, c)))), h('tbody', {}, rows)));
    const warnbox = (kids, err) => h('div', { class: 'uf-warnbox' + (err ? ' err' : '') }, kids);
    const nameOf = (name, id) => h('span', { class: 'uf-who' }, h('b', {}, name || '(no name)'), h('small', {}, id));

    async function call(name, params) {
      try { return await rpc(name, params || {}); }
      catch (e) { const d = L.describeRpcError(e.message); const err = new Error(d.text); err.kind = d.kind; throw err; }
    }
    function errorPanel(e, retry) {
      return h('div', { class: 'panel' }, h('h3', {}, e.kind === 'missing' ? 'Not installed on this server' : 'Could not load'), h('p', { class: 'warn' }, e.message),
        e.kind === 'missing' ? note(e.hint || 'Apply migrations 0029-0036 and 0042 (Unified Search) to this Supabase project, then reload.') : null, retry ? btn('Try again', retry) : null);
    }
    // Paints `fn()` into a fresh host; an older load can never paint into a newer screen.
    function paint(host, fn) {
      const my = ++seq; host.replaceChildren(spin());
      fn().then((el) => { if (my === seq && host.isConnected) host.replaceChildren(...[].concat(el)); })
        .catch((e) => { if (my === seq && host.isConnected) host.replaceChildren(errorPanel(e, () => paint(host, fn))); });
    }
    const updateBadge = () => ctx.setUnifiedBadge(pending + reqPending, { candidates: pending, requests: reqPending });
    async function refreshPending() {
      try { const s = await call('admin_unified_library_stats'); pending = Number(s && s.datasets && s.datasets.candidate) || 0; } catch (e) { /* not installed / offline: no badge */ }
      try { const s = await call('admin_unified_access_get_settings'); reqPending = Number(s && s.pending_requests) || 0; } catch (e) { reqPending = 0; }   // 0044 not applied: no request badge
      updateBadge();
    }
    function download(text, name) {
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const a = h('a', { href: url, download: name, style: 'display:none' }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    const pager = (info, onGo) => (info.total <= PS ? null : h('div', { class: 'uf-pager' },
      btn('‹ Previous', () => onGo(info.prevOffset), 'small', { disabled: !info.hasPrev }), h('span', { class: 'hint' }, info.from + '–' + info.to + ' of ' + num(info.total)),
      btn('Next ›', () => onGo(info.nextOffset), 'small', { disabled: !info.hasNext })));

    // ---------------------------------------------------------------- shell
    const TABS = [['overview', 'Overview'], ['review', 'Review queue'], ['contributors', 'Contributors'], ['import', 'Import'], ['history', 'Import history'], ['access', 'Access'], ['settings', 'Settings']];
    function go(v) { view = v; sub = null; draw(); }
    function draw() {
      const bar = h('div', { class: 'toolbar' }, h('h2', {}, 'Unified Library'),
        h('span', { class: 'seg', role: 'group', 'aria-label': 'View' }, TABS.map(([v, l]) => h('button', { type: 'button', class: v === view ? 'on' : '', 'data-view': v, onclick: () => go(v) }, l,
          v === 'review' && pending > 0 ? h('span', { class: 'badge premium uf-count', title: 'Candidates waiting for review' }, String(pending)) : null,
          v === 'access' && reqPending > 0 ? h('span', { class: 'badge premium uf-count', title: 'Access requests waiting' }, String(reqPending)) : null))),
        btn('Refresh', async () => { await refreshPending(); draw(); toast('Reloaded.'); }, 'small', { id: 'uf-refresh' }));
      body = h('div', { class: 'uf-body' });
      root.replaceChildren(bar, note('Central library of contributor datasets. Only you import and manage them; users will only read ACTIVE data. Every change is an admin-only database function.', 'hint'), body);
      if (sub && sub.type === 'dataset') return paint(body, () => datasetDetail(sub.id));
      if (sub && sub.type === 'contributor') return paint(body, () => contributorDetail(sub.id));
      if (view === 'import') return renderImport(body);
      const fn = { overview, review, contributors, history, access, settings: settingsView }[view];
      paint(body, fn);
    }
    const open = (type, id) => { sub = { type, id, prev: sub }; draw(); };
    const back = () => { sub = sub && sub.prev; draw(); };
    const backBtn = () => btn('‹ Back', back, 'small', { 'data-act': 'back' });

    // ---------------------------------------------------------------- changes (one at a time; always reload from the server afterwards)
    async function change(fn, okMsg) {
      if (busy) { toast('Another change is still running.', true); return false; }
      busy = true; root.classList.add('uf-busy');
      try {
        const r = await fn();
        if (r && r.ok === false) {
          toast(L.lifecycleText(r), true);
          if (r.code === 'collision') collisionModal(r);
          return false;
        }
        toast(okMsg); return true;
      } catch (e) { toast(e.message, true); return false; }
      finally { busy = false; root.classList.remove('uf-busy'); await refreshPending(); if (root.isConnected) draw(); }
    }
    function collisionModal(r) {
      modal('Collision: nothing was changed', h('div', {}, h('p', {}, L.lifecycleText(r)), collisionList(r.assets, r.count)), [{ label: 'Close', run: (c) => c() }]);
    }
    const collisionList = (assets, count) => (!Array.isArray(assets) || !assets.length ? null : h('div', {},
      h('p', { class: 'hint' }, L.plural(Number(count) || assets.length, 'asset') + ' in conflict' + (count > assets.length ? ' (first ' + assets.length + ' shown)' : '') + ':'),
      tbl(['Asset', 'Owned by contributor'], assets.map((a) => h('tr', {}, h('td', {}, h('code', {}, String(a.asset_id))), h('td', {}, h('code', {}, String(a.creator_id))))))));

    // Note dialog used by approve / reject / archive / restore.
    function noteDialog(title, text, label, cls, run) {
      const ta = h('textarea', { id: 'uf-note-input', maxlength: String(L.LIMITS.note), placeholder: 'Optional note (kept with the dataset)' });
      modal(title, h('div', {}, h('p', {}, text), h('div', { class: 'field' }, h('label', {}, 'Note'), ta)), [
        { label: 'Cancel', run: (c) => c() },
        { label, cls, run: async (c) => { c(); await run(ta.value.trim() ? ta.value.trim() : null); } }]);
    }
    const who = (d) => (d.profile_name || d.creator_id) + ' (' + d.creator_id + '), version ' + d.version;
    const act = {
      approve: (d) => noteDialog('Approve candidate', 'Approve ' + who(d) + '? It becomes the ACTIVE dataset of this contributor; a previous active version is archived and removed from the library in the same step. Users see the new data at once.', 'Approve', 'primary',
        (n) => change(() => call('admin_unified_dataset_approve', { p_id: d.id, p_note: n }), 'Approved.')),
      reject: (d) => noteDialog('Reject candidate', 'Reject ' + who(d) + '? It is kept as archived history (never active) and can be deleted or restored later.', 'Reject', 'danger',
        (n) => change(() => call('admin_unified_dataset_reject', { p_id: d.id, p_note: n }), 'Rejected (kept as archived history).')),
      archive: (d) => noteDialog('Archive active dataset', 'Archive ' + who(d) + '? The contributor LEAVES the library until another version is activated (its assets are removed; the download history stays).', 'Archive', 'danger',
        (n) => change(() => call('admin_unified_dataset_archive', { p_id: d.id, p_note: n }), 'Archived.')),
      restore: (d) => noteDialog('Restore archived version', 'Restore ' + who(d) + '? It becomes the ACTIVE dataset; the current active version of this contributor (if any) is archived first.' + (d.was_active === false ? ' This version was never active.' : ''), 'Restore', 'primary',
        (n) => change(() => call('admin_unified_dataset_restore', { p_id: d.id, p_note: n }), 'Restored.')),
      del(d) {
        const input = h('input', { type: 'text', id: 'uf-del-input', autocomplete: 'off', placeholder: d.creator_id });
        const msg = h('p', { class: 'warn', id: 'uf-del-msg' });
        modal('Delete dataset permanently', h('div', {},
          h('p', {}, 'This permanently deletes the stored ' + d.status + ' dataset: ' + who(d) + ', ' + L.plural(Number(d.item_count) || 0, 'item') + '. The complete JSON of this version is lost; the import log row and the download history stay. This cannot be undone.'),
          h('p', { class: 'hint' }, 'Tip: use Export first if you may need the file again.'),
          h('div', { class: 'field' }, h('label', {}, 'Type the contributor id (' + d.creator_id + ') to confirm'), input), msg), [
          { label: 'Cancel', run: (c) => c() },
          { label: 'Delete permanently', cls: 'danger', run: async (c) => {
            if (input.value.trim() !== d.creator_id) { msg.textContent = 'The id does not match.'; return true; }
            c(); const wasOpen = sub && sub.type === 'dataset' && sub.id === d.id;
            const ok = await change(() => call('admin_unified_dataset_delete', { p_id: d.id }), 'Deleted.');
            if (ok && wasOpen) { sub = sub.prev; draw(); }
          } }]);
      },
      async exp(d) {
        try {
          const r = await call('admin_unified_export_dataset', { p_id: d.id });
          if (!r || r.ok !== true) { toast(L.lifecycleText(r), true); return; }
          download(JSON.stringify(r.payload), L.safeFileName(r.file_name, 'metazone-dataset-' + d.id + '.json')); toast('Exported ' + L.safeFileName(r.file_name) + '.');
        } catch (e) { toast(e.message, true); }
      },
    };
    function actionButtons(d, o) {
      const a = L.datasetActions(d); const x = o || {};
      return h('div', { class: 'uf-actions' },
        x.open ? btn(x.openLabel || 'Open', () => open('dataset', d.id), 'small', { 'data-act': 'open' }) : null,
        a.approve ? btn('Approve', () => act.approve(d), 'small primary', { 'data-act': 'approve' }) : null,
        a.reject ? btn('Reject', () => act.reject(d), 'small danger', { 'data-act': 'reject' }) : null,
        a.archive ? btn('Archive', () => act.archive(d), 'small', { 'data-act': 'archive' }) : null,
        a.restore ? btn('Restore', () => act.restore(d), 'small', { 'data-act': 'restore' }) : null,
        a.exp ? btn('Export', () => act.exp(d), 'small', { 'data-act': 'export' }) : null,
        a.del ? btn('Delete', () => act.del(d), 'small danger', { 'data-act': 'delete' }) : null);
    }

    // ---------------------------------------------------------------- overview
    async function overview() {
      const [st, cs, ih] = await Promise.all([call('admin_unified_library_stats'), call('admin_unified_list_contributors', { p_limit: 10, p_offset: 0 }),
        call('admin_unified_import_history', { p_limit: 5, p_offset: 0 })]);
      const ds = st.datasets || {}; pending = Number(ds.candidate) || 0; updateBadge();
      const cats = L.categoryRows(st.assets_by_category);
      const kids = [];
      if (pending > 0) kids.push(h('div', { class: 'panel uf-banner', id: 'uf-pending-banner', role: 'status' }, h('div', { class: 'p-head' },
        h('b', {}, L.plural(pending, 'candidate dataset') + ' waiting for review'), btn('Open review queue', () => go('review'), 'small primary', { 'data-act': 'to-review' }))));
      kids.push(h('div', { class: 'kpis', id: 'uf-kpis' },
        stat(num(st.contributors_active), 'Contributors in the library', 'accent'), stat(num(st.assets_total), 'Assets in the library', 'ok'),
        stat(num(pending), 'Candidates to review', pending ? 'gold' : ''), stat(num(st.library_version), 'Library version')));
      kids.push(h('div', { class: 'ov-cols' },
        h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Library numbers')),
          h('div', { class: 'uf-kvs' }, kv('Contributors (all)', num(st.contributors_total)), kv('Enabled for users', num(st.contributors_enabled)),
            kv('Active datasets', num(ds.active)), kv('Archived versions', num(ds.archived)), kv('Stored datasets size', L.fmtBytes(ds.stored_bytes)),
            kv('Download snapshots', num(st.snapshots_total)), kv('Last activation', fmt(st.last_activation_at)), kv('Last import', fmt(st.last_import_at)))),
        h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Assets by category')),
          cats.length ? h('div', { class: 'uf-bars' }, cats.map((c) => h('div', { class: 'uf-bar' }, h('span', { class: 'uf-bar-l' }, c.key), h('span', { class: 'bt' }, h('i', { style: 'width:' + c.pct + '%' })), h('b', {}, num(c.n)))))
            : note('No assets yet.', 'hint'),
          note('"other" is stored but never shown to users.', 'hint'))));
      kids.push(backupPanel());
      kids.push(h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Contributors'), btn('All contributors', () => go('contributors'), 'small')),
        contributorTable(cs.rows)));
      kids.push(h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Latest imports'), btn('Full history', () => go('history'), 'small')), historyTable(ih.rows)));
      return h('div', { class: 'uf-stack' }, kids);
    }

    // ---------------------------------------------------------------- backup
    function backupPanel() {
      const box = h('div', { class: 'panel', id: 'uf-backup' });
      const render = () => {
        const radio = (v, t, d) => h('label', { class: 'uf-radio' }, h('input', { type: 'radio', name: 'uf-scope', value: v, checked: bk.scope === v, disabled: bk.running, onchange: () => { bk.scope = v; } }), h('span', {}, h('b', {}, t), h('small', {}, d)));
        box.replaceChildren(h('div', { class: 'p-head' }, h('h3', {}, 'Export & backup')),
          h('p', { class: 'hint' }, 'One dataset: open it and press Export. Whole library: this reads every dataset with the same export function and saves Search Bundle files (' + L.fmtBytes(L.LIMITS.backupPartBytes) + ' per file at most). The Import tab accepts those files again.'),
          h('div', { class: 'uf-radios' }, radio('active', 'Active datasets', 'what users see now; a clean restore set'), radio('all', 'All versions', 'also candidates and archived versions; an archive copy, not meant for one-step restore')),
          h('div', { class: 'row' }, bk.running ? btn('Cancel', () => { bk.cancel = true; }, 'small', { id: 'uf-backup-cancel' }) : btn('Download library backup', runBackup, 'primary', { id: 'uf-backup-run' }),
            h('span', { class: 'hint', id: 'uf-backup-status' }, bk.text)));
      };
      const say = (t) => { bk.text = t; render(); };
      async function runBackup() {
        if (bk.running) return; bk.running = true; bk.cancel = false; say('Listing datasets…');
        try {
          const list = []; let off = 0;
          for (;;) {
            const r = await call('admin_unified_list_datasets', { p_status: bk.scope === 'active' ? 'active' : null, p_limit: 200, p_offset: off });
            list.push(...r.rows); off += 200; if (off >= r.total || !r.rows.length) break;
          }
          if (!list.length) { say('Nothing to back up: the library holds no ' + (bk.scope === 'active' ? 'active ' : '') + 'datasets.'); return; }
          list.sort((a, b) => String(a.creator_id).localeCompare(String(b.creator_id)) || a.version - b.version);
          const items = [];
          for (let i = 0; i < list.length; i++) {
            if (bk.cancel) { say('Cancelled. Nothing was saved.'); return; }
            say('Reading dataset ' + (i + 1) + ' of ' + list.length + '…');
            const r = await call('admin_unified_export_dataset', { p_id: list[i].id });
            if (!r || r.ok !== true) throw new Error('Dataset #' + list[i].id + ': ' + L.lifecycleText(r));
            items.push({ payload: r.payload });
          }
          const now = new Date(); const parts = L.planBackupParts(items);
          for (let i = 0; i < parts.length; i++) {
            download(L.buildBundleText(parts[i].packages, now), L.backupFileName(now, i + 1, parts.length));
            if (i < parts.length - 1) await new Promise((res) => setTimeout(res, 500));
          }
          say('Saved ' + L.plural(items.length, 'dataset') + ' in ' + L.plural(parts.length, 'file') + '.'); toast('Backup saved.');
        } catch (e) { say('Backup failed: ' + e.message); toast(e.message, true); }
        finally { bk.running = false; render(); }
      }
      render(); return box;
    }

    // ---------------------------------------------------------------- contributors
    function contributorTable(rows) {
      if (!rows.length) return note('No contributors yet. Import a dataset first.', 'hint');
      return tbl(['Contributor', 'Active version', 'Candidate', 'Versions', 'Assets', 'Enabled', 'Updated', ''], rows.map((c) => h('tr', { 'data-creator': c.creator_id },
        h('td', {}, nameOf(c.name, c.creator_id)),
        h('td', {}, c.active ? h('span', {}, h('span', { class: 'badge ok' }, 'v' + c.active.version), ' ', num(c.active.item_count) + ' items') : h('span', { class: 'badge' }, 'not in library')),
        h('td', {}, c.candidate ? h('a', { href: '#', class: 'uf-link', onclick: (e) => { e.preventDefault(); open('dataset', c.candidate.dataset_id); } }, h('span', { class: 'badge premium' }, 'v' + c.candidate.version + ' to review')) : '—'),
        h('td', {}, num(c.dataset_count) + (Number(c.archived_count) ? ' (' + c.archived_count + ' archived)' : '')),
        h('td', {}, num(c.asset_count)), h('td', {}, c.enabled == null ? '—' : c.enabled ? h('span', { class: 'badge ok' }, 'Yes') : h('span', { class: 'badge' }, 'No')),
        h('td', {}, fmtShort(c.last_update)), h('td', {}, btn('Open', () => open('contributor', c.creator_id), 'small', { 'data-act': 'open-contributor' })))), 'uf-contributors-table');
    }
    async function contributors() {
      const r = await call('admin_unified_list_contributors', { p_search: ct.q || null, p_limit: PS, p_offset: ct.offset });
      const input = h('input', { type: 'search', id: 'uf-search', placeholder: 'Search by name or creator id', value: ct.q });
      const doSearch = () => { ct.q = input.value.trim(); ct.offset = 0; draw(); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
      return h('div', { class: 'uf-stack' }, h('div', { class: 'row' }, input, btn('Search', doSearch, 'small', { id: 'uf-search-go' }), ct.q ? btn('Clear', () => { ct.q = ''; ct.offset = 0; draw(); }, 'small') : null),
        contributorTable(r.rows), pager(L.pageInfo(r.total, r.limit, r.offset), (o) => { ct.offset = o; draw(); }));
    }
    async function contributorDetail(cid) {
      const [ds, cs] = await Promise.all([call('admin_unified_list_datasets', { p_creator_id: cid, p_limit: 200, p_offset: 0 }), call('admin_unified_list_contributors', { p_search: cid, p_limit: 50, p_offset: 0 })]);
      const c = cs.rows.find((x) => x.creator_id === cid) || {};
      const name = c.name || (ds.rows[0] && ds.rows[0].profile_name) || '';
      return h('div', { class: 'uf-stack' }, h('div', { class: 'toolbar' }, backBtn(), h('h3', {}, 'Contributor ', h('code', {}, cid), name ? ' · ' + name : '')),
        h('div', { class: 'panel' }, h('div', { class: 'uf-kvs' }, kv('Name', name), kv('Creator id', cid), kv('Enabled for users', c.enabled == null ? '—' : c.enabled ? 'Yes' : 'No'),
          kv('Assets in the library', num(c.asset_count)), kv('Versions', num(ds.total)), kv('Last update', fmt(c.last_update))),
          contributorActions(cid, c, name)),
        h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Dataset versions'), h('span', {}, 'newest first')), versionsTable(ds.rows)));
    }
    // ---------------------------------------------------------------- contributor administration (migration 0046; the database decides, this only asks and confirms)
    const cact = {
      enable: (cid, name, on) => modal(on ? 'Enable contributor' : 'Disable contributor', h('div', {},
        h('p', {}, on ? 'Enable ' + (name || cid) + ' (' + cid + ')? Users can see its assets again as soon as it has an active dataset.'
          : 'Disable ' + (name || cid) + ' (' + cid + ')? Its assets disappear from user search at once. Nothing is deleted: datasets, assets and the download history stay, and you can enable it again.'),
        h('p', { class: 'hint' }, 'A disabled contributor stays disabled when a new version is approved or restored.')), [
        { label: 'Cancel', run: (c) => c() },
        { label: on ? 'Enable' : 'Disable', cls: on ? 'primary' : 'danger', run: async (c) => { c();
          await change(() => call('admin_unified_contributor_set_enabled', { p_creator_id: cid, p_enabled: on }), on ? 'Contributor enabled.' : 'Contributor disabled.'); } }]),
      rename(cid, name) {
        const input = h('input', { type: 'text', id: 'uf-rename-input', autocomplete: 'off', maxlength: String(L.LIMITS.contributorName * 2), value: name || '' });
        const msg = h('p', { class: 'warn', id: 'uf-rename-msg' });
        modal('Rename contributor', h('div', {},
          h('p', {}, 'The name is shown to users (result cards and contributor lookup). The creator id ' + cid + ' never changes.'),
          h('div', { class: 'field' }, h('label', {}, 'Name (1-' + L.LIMITS.contributorName + ' characters)'), input), msg,
          h('p', { class: 'hint' }, 'Importing or approving a NEWER dataset of this contributor whose file carries a different name replaces the name again. This is a correction of the current name, not a lock.')), [
          { label: 'Cancel', run: (c) => c() },
          { label: 'Save name', cls: 'primary', run: async (c) => {
            const v = L.checkName(input.value); if (!v.ok) { msg.textContent = v.error; return true; }
            if (v.name === (name || '')) { c(); toast('The name is unchanged.'); return false; }
            c(); await change(() => call('admin_unified_contributor_rename', { p_creator_id: cid, p_name: v.name }), 'Contributor renamed.'); } }]);
      },
      async del(cid, name) {
        let rows;
        try { rows = []; let off = 0; for (;;) { const r = await call('admin_unified_list_datasets', { p_creator_id: cid, p_limit: 200, p_offset: off }); rows.push(...r.rows); off += 200; if (off >= r.total || !r.rows.length) break; } }
        catch (e) { toast(e.message, true); return; }
        const plan = L.deletePlan(rows);
        const who2 = (name ? name + ' (' + cid + ')' : cid);
        if (plan.active) {
          modal('Delete contributor', h('div', {}, h('p', {}, who2 + ' still has an ACTIVE dataset (version ' + plan.active.version + '). An active dataset cannot be deleted: archive it first in "Dataset versions", then delete the contributor.')), [{ label: 'Close', run: (c) => c() }]);
          return;
        }
        let backedUp = false, running = false;
        const status = h('p', { class: 'hint', id: 'uf-cdel-status' }, plan.versions ? 'No backup saved yet.' : '');
        const input = h('input', { type: 'text', id: 'uf-cdel-input', autocomplete: 'off', placeholder: cid });
        const msg = h('p', { class: 'warn', id: 'uf-cdel-msg' });
        const bkBtn = btn('Download backup of ' + L.plural(plan.versions, 'version'), async () => {
          if (running || !plan.versions) return; running = true; bkBtn.disabled = true; status.textContent = 'Reading…';
          try {
            const items = [];
            for (let i = 0; i < rows.length; i++) {
              status.textContent = 'Reading version ' + (i + 1) + ' of ' + rows.length + '…';
              const r = await call('admin_unified_export_dataset', { p_id: rows[i].id });
              if (!r || r.ok !== true) throw new Error('Version ' + rows[i].version + ': ' + L.lifecycleText(r));
              items.push({ payload: r.payload });
            }
            const now = new Date(); const parts = L.planBackupParts(items);
            for (let i = 0; i < parts.length; i++) { download(L.buildBundleText(parts[i].packages, now), L.contributorBackupFileName(cid, now, i + 1, parts.length)); if (i < parts.length - 1) await new Promise((res) => setTimeout(res, 500)); }
            backedUp = true; status.textContent = 'Backup saved: ' + L.plural(items.length, 'version') + ' in ' + L.plural(parts.length, 'file') + '. Keep it; it restores through Import.';
          } catch (e) { status.textContent = 'Backup failed: ' + e.message; } finally { running = false; bkBtn.disabled = false; }
        }, 'small', { id: 'uf-cdel-backup' });
        modal('Delete contributor permanently', h('div', {},
          h('p', {}, 'This permanently deletes ' + who2 + ': ' + L.plural(plan.versions, 'stored version') + (plan.candidates ? ' (including the pending candidate)' : '') + ', ' + L.plural(plan.items, 'item') + ' in total, and the contributor profile. Other contributors are not touched.'),
          h('p', { class: 'hint' }, 'Kept: the daily download history of its assets and the import log. If this contributor is imported again later it starts again as a new contributor (enabled, version 1).'),
          h('div', { class: 'row' }, bkBtn), status,
          h('div', { class: 'field' }, h('label', {}, 'Type the contributor id (' + cid + ') to confirm'), input), msg), [
          { label: 'Cancel', run: (c) => c() },
          { label: 'Delete permanently', cls: 'danger', run: async (c) => {
            if (running) { msg.textContent = 'Wait for the backup to finish.'; return true; }
            if (plan.versions && !backedUp) { msg.textContent = 'Download the backup first.'; return true; }
            if (input.value.trim() !== cid) { msg.textContent = 'The id does not match.'; return true; }
            c(); const ok = await change(() => call('admin_unified_contributor_delete', { p_creator_id: cid, p_confirm: input.value.trim() }), 'Contributor deleted.');
            if (ok) { sub = sub && sub.prev; draw(); }
          } }]);
      },
    };
    function contributorActions(cid, c, name) {
      const hasProfile = c.enabled != null;
      return h('div', {},
        h('div', { class: 'uf-actions', id: 'uf-contributor-actions' },
          hasProfile ? btn(c.enabled ? 'Disable' : 'Enable', () => cact.enable(cid, name, !c.enabled), c.enabled ? 'small danger' : 'small primary', { 'data-act': c.enabled ? 'disable' : 'enable' }) : null,
          hasProfile ? btn('Rename', () => cact.rename(cid, name), 'small', { 'data-act': 'rename' }) : null,
          btn('Delete contributor', () => cact.del(cid, name), 'small danger', { 'data-act': 'delete-contributor' })),
        hasProfile ? null : note('No profile yet: enabling, disabling and renaming become available when a dataset of this contributor has been activated.', 'hint'),
        note('Disable hides a contributor from users and keeps all data. Delete removes its stored versions and profile for good (a backup is required first); the download history stays.', 'hint'));
    }
    function versionsTable(rows) {
      if (!rows.length) return note('This contributor has no stored datasets.', 'hint');
      return tbl(['Version', 'Status', 'Items', 'Search date', 'Imported', 'Activated', 'Note', ''], rows.map((d) => h('tr', { 'data-dataset': d.id },
        h('td', {}, 'v' + d.version, h('small', { class: 'uf-id' }, ' #' + d.id)), h('td', {}, badge(L.statusBadge(d.status, d.was_active))), h('td', {}, num(d.item_count)),
        h('td', {}, fmtShort(d.searched_at)), h('td', {}, fmtShort(d.created_at)), h('td', {}, fmtShort(d.activated_at)), h('td', { class: 'uf-wrap uf-note-cell' }, d.note || '—'),
        h('td', { class: 'uf-wrap' }, actionButtons(d, { open: true })))), 'uf-versions-table');
    }

    // ---------------------------------------------------------------- approve all (0044): ONE server call for the candidates listed in the dialog
    function approveAllDialog(rows, total) {
      if (busy) { toast('Another change is still running.', true); return; }
      const pv = L.approveAllPreview(rows, 20);
      if (!pv.count) { toast('There are no candidates to approve.', true); return; }
      const ta = h('textarea', { id: 'uf-note-input', maxlength: String(L.LIMITS.note), placeholder: 'Optional note (kept with each approved dataset)' });
      modal('Approve all candidates', h('div', { id: 'uf-approve-all-dialog' },
        h('p', {}, 'Approve ' + L.plural(pv.count, 'candidate') + '? Each one becomes the ACTIVE dataset of its contributor; the previous active version is archived and removed from the library in the same step. Users see the new data at once.'),
        h('p', { class: 'hint' }, 'Candidates are approved oldest first. If two of them hold the same asset id, the older one is approved and the other is refused (it stays a candidate).'),
        Number(total) > rows.length ? h('p', { class: 'warn' }, 'The queue lists ' + rows.length + ' of ' + num(total) + ' candidates. Only the ' + rows.length + ' listed here are approved.') : null,
        h('ul', { class: 'uf-approve-list', id: 'uf-approve-list' }, pv.shown.map((x) => h('li', { 'data-dataset': x.id }, x.label))),
        pv.more ? h('p', { class: 'hint' }, 'and ' + L.plural(pv.more, 'more candidate') + '.') : null,
        h('div', { class: 'field' }, h('label', {}, 'Note'), ta)), [
        { label: 'Cancel', run: (c) => c() },
        { label: 'Approve ' + L.plural(pv.count, 'candidate'), cls: 'primary', run: async (c) => { c(); await runApproveAll(rows, ta.value); } }]);
    }
    async function runApproveAll(rows, noteText) {
      if (busy) { toast('Another change is still running.', true); return; }
      const a = L.approveAllArgs(rows, noteText);
      if (!a.ok) { toast(a.error, true); return; }
      busy = true; root.classList.add('uf-busy');
      let out = null; let err = null;
      try { out = L.approveAllOutcome(await call('admin_unified_dataset_approve_all', a.args), rows); }
      catch (e) { err = e.kind === 'missing' ? L.APPROVE_ALL_MISSING : e.message; }
      finally { busy = false; root.classList.remove('uf-busy'); await refreshPending(); if (root.isConnected) draw(); }   // queue, tab badge and nav badge come from the server again
      if (err) { toast(err, true); return; }
      if (!out.failed.length) { toast(out.text, out.level !== 'ok'); return; }
      toast(out.text, true);
      modal('Approve all: result', h('div', { id: 'uf-approve-all-result' }, h('p', {}, out.text),
        h('p', { class: 'hint' }, 'A candidate that failed was not changed: it is still a candidate and the previous active version of its contributor is still active.'),
        tbl(['Contributor', 'Version', 'Why it was not approved'], out.failed.map((f) => h('tr', { 'data-dataset': f.id, 'data-code': f.code },
          h('td', {}, f.creatorId ? nameOf(f.name, f.creatorId) : f.name), h('td', {}, f.version == null ? '—' : 'v' + f.version), h('td', { class: 'uf-wrap' }, f.reason)))),
        ...out.failed.filter((f) => f.code === 'collision' && f.assets).map((f) => h('div', {}, h('p', { class: 'uf-note' }, h('b', {}, f.name)), collisionList(f.assets, f.count)))),
        [{ label: 'Close', run: (c) => c() }]);
    }

    // ---------------------------------------------------------------- review queue
    async function review() {
      const r = await call('admin_unified_list_datasets', { p_status: 'candidate', p_limit: 200, p_offset: 0 });
      pending = r.total; updateBadge();
      if (!r.rows.length) return h('div', { class: 'panel' }, h('h3', {}, 'Nothing to review'), note('Candidates appear here when you import a new version for a contributor that already has data. Approve replaces the active version; reject keeps it as history.', 'hint'));
      return h('div', { class: 'uf-stack' }, note('A replacement stays a candidate until you approve it. Open one to see what changed against the active dataset.', 'hint'),
        h('div', { class: 'toolbar' }, btn('Approve all (' + r.rows.length + ')', () => approveAllDialog(r.rows, r.total), 'small primary', { 'data-act': 'approve-all', id: 'uf-approve-all' }),
          r.total > r.rows.length ? h('span', { class: 'hint' }, 'Showing ' + r.rows.length + ' of ' + num(r.total) + ' candidates; Approve all handles only the listed ones.') : null),
        tbl(['Contributor', 'Version', 'Items', 'Search date', 'Imported', 'Note', ''], r.rows.map((d) => h('tr', { 'data-dataset': d.id },
          h('td', {}, nameOf(d.profile_name, d.creator_id)), h('td', {}, 'v' + d.version), h('td', {}, num(d.item_count)), h('td', {}, fmtShort(d.searched_at)), h('td', {}, fmtShort(d.created_at)),
          h('td', { class: 'uf-wrap uf-note-cell' }, d.note || '—'), h('td', {}, btn('Review', () => open('dataset', d.id), 'small primary', { 'data-act': 'review' })))), 'uf-review-table'));
    }

    // ---------------------------------------------------------------- dataset detail
    async function datasetDetail(id) {
      const r = await call('admin_unified_get_dataset', { p_id: id });
      if (!r || r.ok !== true) return h('div', { class: 'panel' }, h('div', { class: 'toolbar' }, backBtn()), h('p', { class: 'warn' }, L.lifecycleText(r)));
      const d = r.dataset, imp0 = r.import, rv = r.review;
      const kids = [h('div', { class: 'toolbar' }, backBtn(), h('h3', {}, 'Dataset #' + d.id + ' · ', h('code', {}, d.creator_id), ' v' + d.version), badge(L.statusBadge(d.status, d.was_active)),
        h('span', { class: 'uf-spacer' }), actionButtons(d))];
      kids.push(h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Dataset')), h('div', { class: 'uf-kvs' },
        kv('Contributor', d.profile_name ? d.profile_name + ' (' + d.creator_id + ')' : d.creator_id), kv('Version', d.version), kv('Items', num(d.item_count)), kv('Stored size', L.fmtBytes(d.payload_bytes)),
        kv('Label', d.label), kv('Search date', fmt(d.searched_at)), kv('Imported', fmt(d.created_at)), kv('Imported by', d.created_by_email),
        kv('Activated', fmt(d.activated_at)), kv('Activated by', d.activated_by_email), kv('Archived', fmt(d.archived_at)), kv('Archived by', d.archived_by_email),
        kv('Assets in library now', num(d.asset_count_in_library)), kv('Content hash', L.shortSha(d.payload_sha256)), kv('Note', d.note)),
        d.status === 'archived' && d.was_active === false ? note('This version was never active (rejected candidate or never approved).', 'hint') : null));
      if (d.status === 'candidate') kids.push(reviewPanel(d, rv));
      if (imp0) kids.push(h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Import log')), h('div', { class: 'uf-kvs' },
        kv('Received', fmt(imp0.received_at)), kv('Status', imp0.status), kv('By', imp0.admin_email), kv('Items', num(imp0.item_count)), kv('App version', imp0.app_version),
        kv('Flags', Array.isArray(imp0.flags) && imp0.flags.length ? imp0.flags.map(L.warningText).join(' ') : '—'))));
      return h('div', { class: 'uf-stack' }, kids);
    }
    function reviewPanel(d, rv) {
      if (!rv) return h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Review')),
        note('This contributor has no active dataset, so there is nothing to compare with. Approving activates this version as the first one.', 'hint'));
      const sample = (title, rows, n) => h('div', {}, h('h4', {}, title + ' (' + num(n) + ')'), rows.length
        ? tbl(['Asset', 'Title'], rows.map((a) => h('tr', {}, h('td', {}, h('code', {}, String(a.asset_id))), h('td', { class: 'uf-wrap' }, a.title || '—')))) : note('None.', 'hint'),
        n > rows.length ? note('First ' + rows.length + ' shown.', 'hint') : null);
      return h('div', { class: 'panel', id: 'uf-review' }, h('div', { class: 'p-head' }, h('h3', {}, 'Review: this candidate against the active dataset')),
        rv.older_than_active ? warnbox([h('b', {}, 'Older than the active dataset. '), 'This candidate was searched BEFORE the active one (' + fmt(rv.candidate_searched_at) + ' < ' + fmt(rv.active_searched_at) + '). Approving it would replace newer data with older data.']) : null,
        h('table', { class: 'uf-cmp' }, h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, 'Active (v' + rv.active_version + ')'), h('th', {}, 'Candidate (v' + d.version + ')'))),
          h('tbody', {}, h('tr', {}, h('td', {}, 'Items'), h('td', {}, num(rv.active_items)), h('td', {}, num(rv.candidate_items))),
            h('tr', {}, h('td', {}, 'Search date'), h('td', {}, fmt(rv.active_searched_at)), h('td', {}, fmt(rv.candidate_searched_at))))),
        h('div', { class: 'uf-kvs' }, kv('New assets (not in active)', num(rv.added_count)), kv('Assets dropped (only in active)', num(rv.removed_count)),
          kv('Item count change', (Number(rv.candidate_items) - Number(rv.active_items) >= 0 ? '+' : '') + num(Number(rv.candidate_items) - Number(rv.active_items)))),
        h('div', { class: 'ov-cols' }, sample('New assets', rv.added_sample || [], rv.added_count), sample('Dropped assets', rv.removed_sample || [], rv.removed_count)));
    }

    // ---------------------------------------------------------------- import history
    function historyTable(rows) {
      if (!rows.length) return note('No imports yet.', 'hint');
      return tbl(['Received', 'Result', 'Contributor', 'Label', 'Items', 'By', 'Dataset', 'Detail'], rows.map((x) => h('tr', { 'data-import': x.id },
        h('td', {}, fmtShort(x.received_at)), h('td', {}, badge(L.importStatusBadge(x.status))), h('td', {}, x.creator_id ? h('code', {}, x.creator_id) : '—'), h('td', { class: 'uf-wrap' }, x.label || '—'),
        h('td', {}, x.item_count == null ? '—' : num(x.item_count)), h('td', { class: 'uf-clip' }, x.admin_email || '—'),
        h('td', {}, x.dataset_id ? h('a', { href: '#', class: 'uf-link', onclick: (e) => { e.preventDefault(); open('dataset', x.dataset_id); } }, '#' + x.dataset_id + ' · ' + (x.dataset_status || '')) : '—'),
        h('td', { class: 'uf-wrap hint' }, [x.reject_reason, Array.isArray(x.flags) && x.flags.length ? x.flags.map(L.warningText).join(' ') : ''].filter(Boolean).join(' · ') || '—'))), 'uf-history-table');
    }
    async function history() {
      const r = await call('admin_unified_import_history', { p_creator_id: hs.creator || null, p_limit: PS, p_offset: hs.offset });
      const input = h('input', { type: 'text', id: 'uf-hist-filter', placeholder: 'Filter by creator id', value: hs.creator });
      const apply = () => { hs.creator = input.value.trim(); hs.offset = 0; draw(); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
      return h('div', { class: 'uf-stack' }, h('div', { class: 'row' }, input, btn('Filter', apply, 'small'), hs.creator ? btn('Clear', () => { hs.creator = ''; hs.offset = 0; draw(); }, 'small') : null),
        historyTable(r.rows), pager(L.pageInfo(r.total, r.limit, r.offset), (o) => { hs.offset = o; draw(); }));
    }

    // ---------------------------------------------------------------- access (Part 10)
    // Who may READ the library (migration 0044). Every decision is made by the database; this only shows state and sends the admin's choices.
    const userCell = (u) => h('span', { class: 'uf-who' }, h('b', {}, u.email || '(no e-mail)'), h('small', {}, (u.nickname ? u.nickname + ' · ' : '') + String(u.user_id).slice(0, 8)));
    const planBadge = (p) => h('span', { class: 'badge ' + (p === 'premium' ? 'premium' : '') }, p || '—');

    async function access() {
      let s;
      try { s = await call('admin_unified_access_get_settings'); }
      catch (e) { if (e.kind === 'missing') { e.message = 'The Unified Search access functions are not installed on this server (migration 0034 is missing).'; e.hint = 'Apply migration 0034_unified_search_access.sql, then reload.'; } throw e; }
      reqPending = Number(s.pending_requests) || 0; updateBadge();
      const usersCall = ac.mode === 'search'
        ? (ac.q ? call('admin_unified_access_search_users', { p_search: ac.q, p_limit: PS, p_offset: ac.offset }) : Promise.resolve(null))
        : call('admin_unified_access_list_overrides', { p_limit: PS, p_offset: ac.offset });
      const [rq, users] = await Promise.all([call('admin_unified_access_list_requests', { p_status: ac.status === 'all' ? null : ac.status, p_limit: 100 }), usersCall]);
      return h('div', { class: 'uf-stack' }, accessSettingsPanel(s), requestsPanel(rq), usersPanel(users));
    }
    function accessSettingsPanel(s) {
      const g = h('input', { type: 'checkbox', id: 'uf-ac-global', checked: s.enabled }), fr = h('input', { type: 'checkbox', id: 'uf-ac-free', checked: s.allow_free }), pr = h('input', { type: 'checkbox', id: 'uf-ac-premium', checked: s.allow_premium });
      const row = (inp, t, d) => h('label', { class: 'uf-switch' }, h('span', {}, h('b', {}, t), h('small', {}, d)), inp);
      const save = () => {
        const p = L.accessSettingsParams({ enabled: g.checked, allow_free: fr.checked, allow_premium: pr.checked }, s);
        if (!p.changed) { toast('Nothing changed.'); return; }
        const go2 = () => change(() => call('admin_unified_access_set_settings', p.call), 'Access settings saved.');
        if (!p.opens.length) return go2();
        modal('Open Unified Search to a whole plan?', h('p', {}, 'After this, every ' + p.opens.join(' and every ') + ' user can read the shared library (unless you block them personally). Continue?'), [
          { label: 'Cancel', run: (c) => c() }, { label: 'Save', cls: 'primary', run: async (c) => { c(); await go2(); } }]);
      };
      return h('div', { class: 'panel', id: 'uf-access-settings' }, h('div', { class: 'p-head' }, h('h3', {}, 'Who can use Unified Search'),
        h('span', {}, s.updated_at ? 'changed ' + fmt(s.updated_at) + (s.updated_by_email ? ' by ' + s.updated_by_email : '') : 'never changed (everything OFF)')),
        s.enabled ? null : warnbox('Unified Search is OFF for everyone, including users with a personal permission. Switch the global switch on to let any permission take effect.'),
        row(g, 'Global switch', 'OFF = nobody, whatever the plan or personal permissions say.'),
        row(fr, 'Free accounts', 'Free users without a personal decision.'), row(pr, 'Premium accounts', 'Premium users without a personal decision.'),
        note('Order: global switch, then a personal decision (ON or OFF, optionally until a date), then the plan switch. It does not depend on Premium. There is no automatic admin bypass: give yourself a personal ON to see the page.', 'hint'),
        h('div', { class: 'row' }, btn('Save', save, 'primary', { id: 'uf-ac-save' }),
          h('span', { class: 'hint' }, num(s.overrides_on) + ' personal ON · ' + num(s.overrides_off) + ' personal OFF · ' + num(s.overrides_expired) + ' expired')));
    }
    function requestsPanel(rq) {
      const seg = h('span', { class: 'seg', role: 'group', 'aria-label': 'Request filter' }, [['pending', 'Pending'], ['approved', 'Approved'], ['declined', 'Declined'], ['all', 'All']].map(([v, l]) =>
        h('button', { type: 'button', class: ac.status === v ? 'on' : '', 'data-status': v, onclick: () => { ac.status = v; draw(); } }, l)));
      const approve = (r) => {
        const exp = h('input', { type: 'datetime-local', id: 'uf-approve-exp' }); const msg = h('p', { class: 'warn' });
        modal('Approve access request', h('div', {}, h('p', {}, 'Give ' + (r.email || 'this user') + ' a personal ON? They can then use Unified Search' + (r.reason === 'global_off' ? ' as soon as the global switch is ON (it is OFF now).' : '.')),
          h('div', { class: 'field' }, h('label', {}, 'Optional expiry (leave empty for no expiry)'), exp), msg), [
          { label: 'Cancel', run: (c) => c() },
          { label: 'Approve', cls: 'primary', run: async (c) => { const e = L.parseExpiry(exp.value); if (!e.ok) { msg.textContent = e.error; return true; }
            c(); await change(() => call('admin_unified_access_decide_request', { p_request_id: r.id, p_decision: 'approved', p_expires_at: e.iso }), 'Request approved.'); } }]);
      };
      const decline = (r) => modal('Decline access request', h('p', {}, 'Decline the request of ' + (r.email || 'this user') + '? They can ask again after 24 hours.'), [
        { label: 'Cancel', run: (c) => c() }, { label: 'Decline', cls: 'danger', run: async (c) => { c(); await change(() => call('admin_unified_access_decide_request', { p_request_id: r.id, p_decision: 'declined' }), 'Request declined.'); } }]);
      const rows = rq.map((r) => h('tr', { 'data-request': r.id },
        h('td', {}, userCell(r)), h('td', {}, planBadge(r.plan)), h('td', { class: 'uf-wrap uf-msg' }, r.message || '—'), h('td', {}, fmtShort(r.created_at)),
        h('td', {}, badge(L.requestBadge(r.status)), r.decided_at ? h('small', { class: 'uf-id' }, ' ' + fmtShort(r.decided_at) + (r.decided_by_email ? ' · ' + r.decided_by_email : '')) : null),
        h('td', { class: 'uf-wrap' }, badge(L.accessBadge({ allowed: r.allowed_now })), ' ', h('small', { class: 'hint' }, L.accessReasonText(r.reason))),
        h('td', {}, r.status === 'pending' ? h('div', { class: 'uf-actions' }, btn('Approve', () => approve(r), 'small primary', { 'data-act': 'req-approve' }), btn('Decline', () => decline(r), 'small danger', { 'data-act': 'req-decline' })) : null)));
      return h('div', { class: 'panel', id: 'uf-requests' }, h('div', { class: 'p-head' }, h('h3', {}, 'Access requests'), seg),
        rq.length ? tbl(['User', 'Plan', 'Message', 'Requested', 'Status', 'Access now', ''], rows, 'uf-requests-table')
          : note(ac.status === 'pending' ? 'No requests are waiting.' : 'No requests in this list.', 'hint'));
    }
    function grantDialog(u, enabled) {
      const exp = h('input', { type: 'datetime-local', id: 'uf-grant-exp' }), nt = h('input', { type: 'text', id: 'uf-grant-note', maxlength: '200', placeholder: 'Optional note' }), msg = h('p', { class: 'warn' });
      modal(enabled ? 'Allow this user' : 'Block this user', h('div', {}, h('p', {}, (enabled ? 'Personal ON for ' : 'Personal OFF for ') + (u.email || u.user_id) + '. ' + (enabled
        ? 'They can use Unified Search whatever their plan says, once the global switch is ON.' : 'They cannot use Unified Search even if their plan is allowed.')),
        h('div', { class: 'field' }, h('label', {}, 'Optional expiry (leave empty for no expiry; afterwards the plan switch decides again)'), exp),
        h('div', { class: 'field' }, h('label', {}, 'Note'), nt), msg), [
        { label: 'Cancel', run: (c) => c() },
        { label: enabled ? 'Allow' : 'Block', cls: enabled ? 'primary' : 'danger', run: async (c) => { const e = L.parseExpiry(exp.value); if (!e.ok) { msg.textContent = e.error; return true; }
          c(); await change(() => call('admin_unified_access_set_user', { p_user: u.user_id, p_enabled: enabled, p_expires_at: e.iso, p_note: nt.value.trim() || null }), enabled ? 'Personal ON saved.' : 'Personal OFF saved.'); } }]);
    }
    const resetUser = (u) => modal('Remove personal decision', h('p', {}, 'Remove the personal decision of ' + (u.email || u.user_id) + '? The plan switch decides again.'), [
      { label: 'Cancel', run: (c) => c() }, { label: 'Remove', cls: 'danger', run: async (c) => { c(); await change(() => call('admin_unified_access_set_user', { p_user: u.user_id, p_enabled: null }), 'Personal decision removed.'); } }]);
    function usersPanel(res) {
      const modeBtn = (v, l) => h('button', { type: 'button', class: ac.mode === v ? 'on' : '', 'data-mode': v, onclick: () => { ac.mode = v; ac.offset = 0; draw(); } }, l);
      const kids = [h('div', { class: 'p-head' }, h('h3', {}, 'Users'), h('span', { class: 'seg', role: 'group' }, modeBtn('decisions', 'Personal decisions'), modeBtn('search', 'Find a user')))];
      if (ac.mode === 'search') {
        const input = h('input', { type: 'search', id: 'uf-ac-search', placeholder: 'E-mail, nickname or user id', value: ac.q });
        const go2 = () => { ac.q = input.value.trim(); ac.offset = 0; draw(); };
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go2(); });
        kids.push(h('div', { class: 'row' }, input, btn('Search', go2, 'small', { id: 'uf-ac-search-go' }), ac.q ? btn('Clear', () => { ac.q = ''; ac.offset = 0; draw(); }, 'small') : null));
      }
      if (!res) kids.push(note('Type part of an e-mail or nickname, or a full user id, to find a user.', 'hint'));
      else if (!res.rows.length) kids.push(note(ac.mode === 'search' ? 'No user matches.' : 'No personal decisions yet. The plan switches decide for everybody.', 'hint'));
      else kids.push(tbl(['User', 'Plan', 'Access', 'Why', 'Personal decision', ''], res.rows.map((u) => { const oi = L.overrideInfo(u, fmtShort);
        return h('tr', { 'data-user': u.user_id },
          h('td', {}, userCell(u)), h('td', {}, planBadge(u.plan)), h('td', {}, badge(L.accessBadge(u))), h('td', { class: 'uf-wrap hint' }, L.accessReasonText(u.reason)),
          h('td', { class: 'uf-wrap' }, oi ? badge(oi) : '—', u.override_note ? h('small', { class: 'uf-id' }, ' ' + u.override_note) : null, u.request_pending ? h('span', { class: 'badge premium' }, 'request pending') : null),
          h('td', {}, h('div', { class: 'uf-actions' }, btn('Allow', () => grantDialog(u, true), 'small', { 'data-act': 'user-allow' }), btn('Block', () => grantDialog(u, false), 'small', { 'data-act': 'user-block' }),
            oi ? btn('Remove', () => resetUser(u), 'small', { 'data-act': 'user-reset' }) : null))); }), 'uf-users-table'));
      if (res) kids.push(pager(L.pageInfo(res.total, res.limit, res.offset), (o) => { ac.offset = o; draw(); }));
      return h('div', { class: 'panel', id: 'uf-users' }, kids);
    }

    // ---------------------------------------------------------------- settings
    async function settingsView() {
      const s = await call('admin_unified_get_settings'); settings = s;
      const f = { bytes: h('input', { type: 'number', id: 'uf-set-bytes', min: '1024', max: '4194304', value: String(s.max_package_bytes) }),
        items: h('input', { type: 'number', id: 'uf-set-items', min: '1', max: '5000', value: String(s.max_items) }),
        hosts: h('textarea', { id: 'uf-set-hosts', rows: '4' }) };
      f.hosts.value = (s.url_hosts || []).join('\n');
      const msg = h('p', { class: 'warn', id: 'uf-set-msg' });
      const save = async () => {
        const p = L.parseSettingsForm({ max_package_bytes: f.bytes.value, max_items: f.items.value, url_hosts: f.hosts.value }, s);
        if (!p.ok) { msg.textContent = p.errors.join(' '); return; }
        msg.textContent = '';
        if (await change(() => call('admin_unified_set_settings', p.call), 'Settings saved.')) settings = null;
      };
      return h('div', { class: 'panel uf-narrow' }, h('div', { class: 'p-head' }, h('h3', {}, 'Import limits')),
        note('Limits apply to future imports only. Hard ceilings in the database: 4 MB and 5000 items per package.', 'hint'),
        h('div', { class: 'field' }, h('label', {}, 'Maximum package size (bytes) · ' + L.fmtBytes(s.max_package_bytes)), f.bytes),
        h('div', { class: 'field' }, h('label', {}, 'Maximum items per package'), f.items),
        h('div', { class: 'field' }, h('label', {}, 'Allowed link hosts (one per line; a sub-domain of a listed host is allowed)'), f.hosts),
        note('Changing the hosts affects future validation only; links already stored are not rewritten.', 'hint'), msg,
        h('div', { class: 'row' }, btn('Save settings', save, 'primary', { id: 'uf-set-save' }), h('span', { class: 'hint' }, s.updated_at ? 'Last changed ' + fmt(s.updated_at) + (s.updated_by_email ? ' by ' + s.updated_by_email : '') : 'Never changed (defaults).')));
    }

    // ---------------------------------------------------------------- import
    function freshImport() { return { phase: 'idle', file: null, parsed: null, rows: [], error: '', note: '', activateNew: true, run: 0, cancel: false, progress: '' }; }
    const resetImport = () => { const keep = { note: imp.note, activateNew: imp.activateNew }; imp.run++; Object.assign(imp, freshImport(), keep, { run: imp.run }); };
    let importHost = null;
    const rerender = () => { if (importHost && importHost.isConnected && view === 'import' && !sub) renderImport(importHost); };
    const eligible = (r) => r.st === 'previewed' && r.pre && r.pre.ok === true && r.pre.can_import === true;

    async function ensureSettings() { if (!settings) { try { settings = await call('admin_unified_get_settings'); } catch (e) { /* the server checks the size anyway */ } } }
    async function pickFile(file) {
      resetImport(); const c = L.checkFile(file);
      if (!c.ok) { imp.error = c.errors.join(' '); return rerender(); }
      imp.file = file; imp.phase = 'reading'; const my = imp.run; rerender();
      let text; try { text = await file.text(); } catch (e) { imp.error = 'The file could not be read.'; imp.phase = 'idle'; return rerender(); }
      await ensureSettings(); if (my !== imp.run) return;
      const p = L.parseImportText(text, { packageBytes: settings && settings.max_package_bytes });
      if (!p.ok) { imp.error = p.error; imp.phase = 'idle'; return rerender(); }
      imp.parsed = p; imp.rows = p.packages.map((e) => ({ e, st: e.local === 'ready' ? 'queued' : 'skipped', pre: null, err: '', out: null, open: false }));
      imp.phase = 'previewing'; rerender();
      let n = 0;
      for (const r of imp.rows) {
        if (my !== imp.run || imp.cancel) break;
        if (r.st !== 'queued') continue;
        r.st = 'checking'; imp.progress = 'Checking package ' + r.e.index + ' of ' + imp.rows.length + '…'; if (imp.rows.length <= 20 || n % 10 === 0) rerender();
        try { r.pre = r.e.kind === 'keyword' ? await call('admin_unified_keyword_tag', { p_payload: r.e.payload, p_apply: false }) : await call('admin_unified_import_preview', { p_payload: r.e.payload }); r.st = 'previewed'; } catch (e) { r.err = e.message; r.st = 'error'; if (e.kind === 'forbidden' || (e.kind === 'missing' && r.e.kind !== 'keyword')) break; }
        n++;
      }
      if (my !== imp.run) return;
      for (const r of imp.rows) if (r.st === 'queued' || r.st === 'checking') r.st = imp.cancel ? 'cancelled' : 'error';
      imp.phase = 'ready'; imp.progress = ''; rerender();
    }
    function startImport() {
      const rows = imp.rows.filter(eligible); if (!rows.length) return;
      const act0 = rows.filter((r) => r.pre.classification === 'new' && imp.activateNew).length;
      const tags = rows.filter((r) => r.pre.classification === 'keyword').length;
      modal('Confirm import', h('div', {},
        h('p', {}, 'Import ' + L.plural(rows.length, 'package') + ' into the library?'),
        h('ul', { class: 'uf-list' }, h('li', {}, L.plural(act0, 'new contributor') + ' will be ACTIVE immediately.'), h('li', {}, L.plural(rows.length - act0 - tags, 'package') + ' will be stored as a CANDIDATE for review.'), tags ? h('li', {}, L.plural(tags, 'keyword package') + ' will only add keyword tags.') : null),
        imp.rows.some((r) => r.pre && r.pre.ok && r.pre.excluded && r.pre.excluded.items > 0) ? warnbox('Items of other contributors are left out (see the details).') : null,
        h('p', { class: 'hint' }, 'The server checks everything again while it stores the data.')), [
        { label: 'Cancel', run: (c) => c() }, { label: 'Import', cls: 'primary', run: async (c) => { c(); await runImport(rows); } }]);
    }
    async function runImport(rows) {
      if (busy) { toast('Another change is still running.', true); return; }
      busy = true; root.classList.add('uf-busy'); imp.phase = 'importing'; const my = imp.run; rerender();
      try {
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]; r.st = 'importing'; imp.progress = 'Importing ' + (i + 1) + ' of ' + rows.length + '…'; rerender();
          try { r.out = r.e.kind === 'keyword' ? await call('admin_unified_keyword_tag', { p_payload: r.e.payload, p_apply: true }) : await call('admin_unified_import_confirm', { p_payload: r.e.payload, p_note: imp.note.trim(), p_activate_new: imp.activateNew }); r.st = r.out && r.out.imported === true ? 'imported' : 'notimported'; }
          catch (e) { r.err = e.message; r.st = 'failed'; if (e.kind === 'forbidden' || (e.kind === 'missing' && r.e.kind !== 'keyword')) break; }
        }
      } finally { busy = false; root.classList.remove('uf-busy'); }
      for (const r of rows) if (r.st === 'importing') r.st = 'cancelled';
      if (my !== imp.run) return;
      imp.phase = 'done'; imp.progress = ''; await refreshPending(); if (view === 'import') draw();
      const ok = rows.filter((r) => r.st === 'imported').length; toast(ok + ' of ' + rows.length + ' imported.', ok < rows.length);
    }

    function previewCard(a) {
      if (!a || a.ok !== true) {
        const errs = L.validatorErrors(a);
        return warnbox([h('b', {}, 'Refused. '), L.refusalText(a), errs.length ? h('ul', {}, errs.map((e) => h('li', {}, (e.path ? e.path + ': ' : '') + e.message + ' (' + e.code + ')'))) : null,
          a && a.error_count > errs.length ? h('p', { class: 'hint' }, a.error_count + ' problems in total, first ' + errs.length + ' shown.') : null,
          a && a.excluded && a.excluded.items ? h('p', { class: 'hint' }, a.excluded.items + ' items belong to other contributors.') : null], true);
      }
      const kids = [];
      const blocked = L.blockedText(a);
      if (a.classification === 'keyword') {
        return h('div', { class: 'uf-detail' }, blocked ? warnbox(blocked) : null,
          h('div', { class: 'uf-kvs' }, kv('Keyword', a.keyword), kv('Assets in package', num(a.items)), kv('In the library now', num(a.in_library)), kv('Already tagged', num(a.already_tagged)), kv('New tags', num(a.added))),
          note('Only the keyword is stored. Datasets and assets are not changed. An asset that is not in the library yet shows the keyword when it arrives.', 'hint'));
      }
      if (blocked) kids.push(warnbox([h('b', {}, L.classBadge(a).text + '. '), blocked], a.blocked_reason !== 'pending_candidate'));
      kids.push(h('div', { class: 'uf-kvs' }, kv('Contributor id', a.creator_id), kv('Name', a.profile_name), kv('Label', a.label), kv('Search date', fmt(a.searched_at)),
        kv('Items kept', num(a.item_count) + (a.source_item_count !== a.item_count ? ' of ' + num(a.source_item_count) : '')), kv('Stored size', L.fmtBytes(a.payload_bytes)), kv('Content hash', L.shortSha(a.payload_sha256)),
        kv('After import', a.can_import ? (a.new_status === 'active' ? (imp.activateNew ? 'Active immediately' : 'Candidate (activation switched off)') : 'Candidate: needs your review') : 'Nothing is stored')));
      if (a.active_dataset) kids.push(note('Active now: version ' + a.active_dataset.version + ', ' + num(a.active_dataset.item_count) + ' items, searched ' + fmt(a.active_dataset.searched_at) + '.', 'hint'));
      if (a.replacement) kids.push(h('div', { class: 'uf-kvs' }, kv('Against the active dataset: new assets', num(a.replacement.added)), kv('Dropped assets', num(a.replacement.removed)), kv('Unchanged assets', num(a.replacement.kept)),
        kv('Active items → new items', num(a.replacement.active_items) + ' → ' + num(a.replacement.new_items))));
      if (a.excluded && a.excluded.items > 0) kids.push(warnbox([h('b', {}, num(a.excluded.items) + ' items of other contributors are left out: '),
        (a.excluded.contributors || []).slice(0, 20).map((c) => h('code', { class: 'uf-pill' }, c.creator_id + ' ×' + c.items))]));
      if (a.collisions && a.collisions.count > 0) kids.push(collisionList(a.collisions.assets, a.collisions.count));
      (a.warnings || []).filter((w) => w !== 'other_contributors_excluded').forEach((w) => kids.push(warnbox(L.warningText(w))));
      return h('div', { class: 'uf-detail' }, kids);
    }
    function rowStatusText(r) {
      if (r.st === 'skipped') return h('span', { class: 'hint' }, r.e.skip);
      if (r.st === 'error' || r.st === 'failed') return h('span', { class: 'warn' }, r.err || 'Not checked.');
      if (r.st === 'queued') return h('span', { class: 'hint' }, 'Waiting…');
      if (r.st === 'checking') return h('span', { class: 'hint' }, 'Checking…');
      if (r.st === 'cancelled') return h('span', { class: 'hint' }, 'Cancelled.');
      if (r.st === 'importing') return h('span', { class: 'hint' }, 'Importing…');
      if (r.out) { const o = L.importOutcome(r.out); return h('span', { class: o.kind === 'imported' ? 'uf-ok' : 'warn' }, o.text); }
      return null;
    }
    function resultBadge(r) {
      if (r.st === 'imported' && r.out.classification === 'keyword') return badge({ text: 'Keyword tagged', cls: 'ok' });
      if (r.st === 'imported') return badge({ text: r.out.status === 'active' ? 'Imported: active' : 'Imported: candidate', cls: 'ok' });
      if (r.st === 'notimported') return badge(r.out && r.out.ok !== true ? { text: 'Refused', cls: 'suspended' } : L.classBadge(r.out));
      if (r.pre) return badge(L.classBadge(r.pre));
      return badge({ text: r.st === 'skipped' ? 'Skipped' : r.st === 'error' || r.st === 'failed' ? 'Error' : '…', cls: r.st === 'skipped' ? '' : 'suspended' });
    }
    function renderImport(host) {
      importHost = host; const kids = [];
      const busyNow = imp.phase === 'reading' || imp.phase === 'previewing' || imp.phase === 'importing';
      const input = h('input', { type: 'file', id: 'uf-file', accept: '.json,application/json', disabled: busyNow, onchange: (e) => { const f = e.target.files && e.target.files[0]; if (f) pickFile(f); } });
      const zone = h('div', { class: 'uf-drop', id: 'uf-drop' }, h('b', {}, 'Drop a Search Package or Search Bundle (.json) here'), h('span', { class: 'hint' }, 'or choose a file. Exported from the app\'s History page, or a backup from this screen. Up to 50 MB.'), input);
      ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); if (!busyNow) zone.classList.add('over'); }));
      ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('over'); }));
      zone.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f && !busyNow) pickFile(f); });
      const noteIn = h('textarea', { id: 'uf-import-note', maxlength: String(L.LIMITS.note), placeholder: 'Optional note stored with the imported dataset(s)', disabled: busyNow, oninput: (e) => { imp.note = e.target.value; } }); noteIn.value = imp.note;
      const actIn = h('input', { type: 'checkbox', id: 'uf-activate-new', checked: imp.activateNew, disabled: busyNow, onchange: (e) => { imp.activateNew = e.target.checked; } });
      kids.push(h('div', { class: 'panel' }, h('div', { class: 'p-head' }, h('h3', {}, 'Import a dataset')), zone,
        h('div', { class: 'field' }, h('label', {}, 'Note'), noteIn),
        h('label', { class: 'uf-check' }, actIn, h('span', {}, 'Activate a NEW contributor immediately. A replacement for an existing contributor is always stored as a candidate and reviewed.')),
        note('Profile packages become datasets. Keyword packages only tag assets with the searched keyword. Nothing is stored until you press Import.', 'hint')));
      if (imp.error) kids.push(warnbox([h('b', {}, 'Cannot use this file. '), imp.error], true));
      if (imp.file && !imp.error) {
        const p = imp.parsed;
        kids.push(h('div', { class: 'panel', id: 'uf-result' },
          h('div', { class: 'p-head' }, h('h3', {}, imp.file.name), h('span', {}, L.fmtBytes(imp.file.size) + (p ? ' · ' + (p.mode === 'bundle' ? 'bundle of ' + L.plural(p.packages.length, 'package') : 'one package') : ''))),
          imp.phase === 'reading' ? spin('Reading the file…') : null,
          imp.progress ? h('div', { class: 'row' }, h('span', { class: 'hint', id: 'uf-progress' }, imp.progress), imp.phase === 'previewing' ? btn('Stop checking', () => { imp.cancel = true; }, 'small') : null) : null,
          p && p.mode === 'package' && imp.rows[0] ? singleResult(imp.rows[0]) : null,
          p && p.mode === 'bundle' ? bundleTable() : null,
          resultActions(busyNow)));
      }
      host.replaceChildren(h('div', { class: 'uf-stack' }, kids));
    }
    function singleResult(r) {
      return h('div', {}, r.st === 'skipped' ? warnbox(r.e.skip, true) : null, r.st === 'error' ? warnbox(r.err, true) : null, r.pre ? previewCard(r.pre) : null,
        r.out ? warnbox(L.importOutcome(r.out).text, r.st !== 'imported') : null, r.st === 'failed' ? warnbox(r.err, true) : null);
    }
    function bundleTable() {
      const rows = [];
      for (const r of imp.rows) {
        rows.push(h('tr', { 'data-pkg': r.e.index },
          h('td', {}, String(r.e.index)), h('td', { class: 'uf-wrap' }, r.e.label || '—'), h('td', {}, r.e.creator_id ? h('code', {}, r.e.creator_id) : '—'), h('td', {}, num(r.e.items)),
          h('td', {}, resultBadge(r)), h('td', { class: 'uf-wrap' }, rowStatusText(r)),
          h('td', {}, r.pre ? btn(r.open ? 'Hide' : 'Details', () => { r.open = !r.open; rerender(); }, 'small') : null)));
        if (r.open && r.pre) rows.push(h('tr', { class: 'uf-open' }, h('td', { colspan: '7' }, previewCard(r.pre))));
      }
      const c = { ok: imp.rows.filter(eligible).length, skip: imp.rows.filter((r) => r.st === 'skipped').length };
      return h('div', {}, note(L.plural(imp.rows.length, 'package') + ': ' + c.ok + ' ready to import' + (c.skip ? ', ' + c.skip + ' skipped' : '') + '. A bundle is split here and each package is imported on its own.', 'hint'),
        tbl(['#', 'Label', 'Contributor', 'Items', 'Result', 'Detail', ''], rows, 'uf-bundle-table'));
    }
    function resultActions(busyNow) {
      const n = imp.rows.filter(eligible).length;
      const done = imp.phase === 'done';
      return h('div', { class: 'row uf-foot' },
        !done ? btn(n > 1 ? 'Import ' + n + ' packages' : 'Import', startImport, 'primary', { id: 'uf-import-go', disabled: busyNow || n === 0 }) : null,
        done && imp.rows.some((r) => r.st === 'imported' && r.out && r.out.status === 'candidate') ? btn('Open review queue', () => go('review'), 'primary', { 'data-act': 'to-review' }) : null,
        btn(done ? 'Import another file' : 'Clear', () => { resetImport(); rerender(); }, '', { disabled: imp.phase === 'importing', id: 'uf-import-clear' }),
        !done && !busyNow && n === 0 && imp.rows.length ? h('span', { class: 'hint' }, 'Nothing can be imported from this file.') : null);
    }

    // ---------------------------------------------------------------- go
    await refreshPending();                 // first, so the tab badge is right on the first paint
    draw();
  }

  window.MZ_UNIFIED_UI = { mount };
})();
