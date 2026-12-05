// Unified Search Part 14 focused browser check: the REAL admin.js / unified_admin.js / unified_logic.js in Chromium against a STUBBED supabase client that imitates the
// 0046 answers (enable / disable, rename, delete). UI behaviour only; NOT a SQL test and NOT a real Supabase test (SQL NOT EXECUTED).
//   NODE_PATH=$(npm root -g) node test_ui/unified_contributor_admin.smoke.js
'use strict';
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { chromium } = require('playwright');
const ROOT = process.env.MZ_ADMIN_ROOT || path.resolve(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const STUB = `
window.__calls = [];
window.supabase = { createClient: () => ({
  auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), getSession: async () => ({ data: { session: { user: { email: 'admin@test' } } } }), signOut: async () => ({}), signInWithPassword: async () => ({ data: {}, error: null }) },
  rpc: async (name, params) => { window.__calls.push({ name, params }); const S = window.__SRV__; const h = S.rpc[name];
    if (!h) return { data: null, error: { message: 'stub: no handler for ' + name } };
    return { data: h(params, S), error: null }; },
  storage: { from: () => ({}) },
}) };`;
const SRV_SRC = `(${function (cfg) {
  const S = { profiles: cfg.profiles, datasets: cfg.datasets, rpc: {}, forceCode: cfg.forceCode || null };
  const pkg = (d) => ({ format: 'metazone.search-package', version: 1, search: { creator_id: d.creator_id, searched_at: 1760000000, count: d.item_count }, items: [] });
  const ids = () => [...new Set([...S.datasets.map((d) => d.creator_id), ...S.profiles.map((p) => p.creator_id)])];
  const prof = (id) => S.profiles.find((p) => p.creator_id === id);
  S.rpc.admin_overview = () => ({}); S.rpc.admin_addon_tools_list = () => [];
  S.rpc.admin_unified_library_stats = () => ({ datasets: { candidate: 0, active: 0, archived: 0 }, library_version: 1 });
  S.rpc.admin_unified_access_get_settings = () => ({ pending_requests: 0 });
  S.rpc.admin_unified_list_contributors = (p) => { const q = (p.p_search || '').toLowerCase();
    const rows = ids().filter((id) => !q || id.startsWith(q) || (prof(id) && prof(id).name.toLowerCase().includes(q))).map((id) => { const p2 = prof(id), ds = S.datasets.filter((d) => d.creator_id === id), a = ds.find((d) => d.status === 'active');
      return { creator_id: id, name: p2 ? p2.name : '', enabled: p2 ? p2.enabled : null, asset_count: a ? a.item_count : 0, last_update: '2026-12-01T10:00:00Z', dataset_count: ds.length, archived_count: ds.filter((d) => d.status === 'archived').length,
        active: a ? { dataset_id: a.id, version: a.version, item_count: a.item_count } : null, candidate: null }; });
    return { total: rows.length, limit: 50, offset: 0, rows }; };
  S.rpc.admin_unified_list_datasets = (p) => { const rows = S.datasets.filter((d) => (!p.p_creator_id || d.creator_id === p.p_creator_id) && (!p.p_status || d.status === p.p_status)).map((d) => ({ ...d, profile_name: prof(d.creator_id) ? prof(d.creator_id).name : null, searched_at: '2026-11-01T00:00:00Z', created_at: '2026-11-02T00:00:00Z', note: '' }));
    return { total: rows.length, limit: 200, offset: 0, rows }; };
  S.rpc.admin_unified_export_dataset = (p) => { const d = S.datasets.find((x) => x.id === p.p_id); return { ok: true, dataset_id: d.id, creator_id: d.creator_id, version: d.version, status: d.status, file_name: 'metazone-dataset-' + d.creator_id + '-v' + d.version + '.json', payload: pkg(d) }; };
  S.rpc.admin_unified_contributor_set_enabled = (p) => { if (S.forceCode) return { ok: false, code: S.forceCode }; const x = prof(p.p_creator_id); if (!x) return { ok: false, code: 'no_profile' }; x.enabled = p.p_enabled; return { ok: true, changed: true, enabled: x.enabled, library_version: 2 }; };
  S.rpc.admin_unified_contributor_rename = (p) => { if (S.forceCode) return { ok: false, code: S.forceCode }; const x = prof(p.p_creator_id); if (!x) return { ok: false, code: 'no_profile' }; x.name = p.p_name; return { ok: true, changed: true, name: x.name, library_version: 2 }; };
  S.rpc.admin_unified_contributor_delete = (p) => { if (S.forceCode) return { ok: false, code: S.forceCode }; if (p.p_confirm !== p.p_creator_id) return { ok: false, code: 'confirmation_mismatch' };
    if (S.datasets.some((d) => d.creator_id === p.p_creator_id && d.status === 'active')) return { ok: false, code: 'has_active_dataset' };
    S.datasets = S.datasets.filter((d) => d.creator_id !== p.p_creator_id); S.profiles = S.profiles.filter((x) => x.creator_id !== p.p_creator_id); return { ok: true, datasets_deleted: 2 }; };
  window.__SRV__ = S;
}})`;
const A = '1000001', B = '2000002', C = '3000003';       // A active + archived, B archived + candidate (delete-able), C no profile (archived only)
const mk = (extra) => ({ profiles: [{ creator_id: A, name: 'Alpha Studio', enabled: true }, { creator_id: B, name: 'Beta', enabled: false }],
  datasets: [{ id: 1, creator_id: A, version: 2, status: 'active', item_count: 50 }, { id: 2, creator_id: A, version: 1, status: 'archived', item_count: 40 },
             { id: 3, creator_id: B, version: 1, status: 'archived', item_count: 7 }, { id: 4, creator_id: B, version: 2, status: 'candidate', item_count: 9 },
             { id: 5, creator_id: C, version: 1, status: 'archived', item_count: 3 }], ...extra });
(async () => {
  const server = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+$/, '/index.html'));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' }); fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch(); const results = [];
  const open = async (cfg, cid) => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, acceptDownloads: true }); const page = await context.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message)); const downloads = []; page.on('download', (d) => downloads.push(d.suggestedFilename()));
    await page.route('**/vendor/supabase.js', (r) => r.fulfill({ contentType: 'text/javascript', body: STUB }));
    await page.addInitScript(`(${SRV_SRC})(${JSON.stringify(cfg)})`);
    await page.goto(url); await page.waitForSelector('.nav button[data-tab="unified"]'); await page.click('.nav button[data-tab="unified"]');
    await page.waitForSelector('#uf-root .toolbar, #uf-root .tabs, #uf-root button'); await page.click('#uf-root button:has-text("Contributors")');
    await page.waitForSelector('#uf-contributors-table'); await page.click(`tr[data-creator="${cid}"] [data-act="open-contributor"]`); await page.waitForSelector('#uf-versions-table');
    return { page, errors, downloads };
  };
  const calls = (page, n) => page.evaluate((n) => window.__calls.filter((c) => c.name === n), n);
  const toasts = (page) => page.$$eval('#toasts .toast', (e) => e.map((x) => x.innerText)).then((t) => t.join('|'));
  const acts = (page) => page.$$eval('#uf-contributor-actions button', (b) => b.map((x) => x.dataset.act));
  const noOverlay = (page) => page.waitForFunction(() => !document.querySelector('.overlay'));
  const run = async (l, fn) => { try { await fn(); results.push([l, 'PASS']); } catch (e) { results.push([l, 'FAIL ' + e.message]); } };
  const OK = '.overlay .foot button:last-child', CANCEL = '.overlay .foot button:first-child';

  await run('detail: actions follow the profile (enabled: Disable / Rename / Delete; disabled: Enable; no profile: Delete only + hint)', async () => {
    let t = await open(mk(), A); assert.deepEqual(await acts(t.page), ['disable', 'rename', 'delete-contributor']); assert.deepEqual(t.errors, []); await t.page.context().close();
    t = await open(mk(), B); assert.deepEqual(await acts(t.page), ['enable', 'rename', 'delete-contributor']); await t.page.context().close();
    t = await open(mk(), C); assert.deepEqual(await acts(t.page), ['delete-contributor']); assert.match(await t.page.$eval('#uf-root', (e) => e.innerText), /No profile yet/); await t.page.context().close();
  });
  await run('disable: confirmation first (cancel = no call), then ONE call {creator id, false}; list shows No; enable reverses', async () => {
    const t = await open(mk(), A); const p = t.page;
    await p.click('[data-act="disable"]'); await p.waitForSelector('.overlay'); assert.match(await p.$eval('.overlay', (e) => e.innerText), /disappear from user search at once.*Nothing is deleted/s);
    await p.click(CANCEL); await noOverlay(p); assert.equal((await calls(p, 'admin_unified_contributor_set_enabled')).length, 0);
    await p.click('[data-act="disable"]'); await p.click(OK); await p.waitForSelector('[data-act="enable"]');
    const c = await calls(p, 'admin_unified_contributor_set_enabled'); assert.deepEqual(c.map((x) => x.params), [{ p_creator_id: A, p_enabled: false }]);
    assert.match(await toasts(p), /Contributor disabled/);
    await p.click('[data-act="enable"]'); await p.waitForSelector('.overlay'); await p.click(OK); await p.waitForSelector('[data-act="disable"]');
    assert.deepEqual((await calls(p, 'admin_unified_contributor_set_enabled')).map((x) => x.params.p_enabled), [false, true]); assert.deepEqual(t.errors, []); await p.context().close();
  });
  await run('rename: empty / 121 chars refused BEFORE any call; valid name trimmed + sent; shown as TEXT (hostile name)', async () => {
    const t = await open(mk(), A); const p = t.page; const n = () => calls(p, 'admin_unified_contributor_rename');
    await p.click('[data-act="rename"]'); await p.waitForSelector('#uf-rename-input'); assert.equal(await p.$eval('#uf-rename-input', (e) => e.value), 'Alpha Studio');
    await p.fill('#uf-rename-input', '   '); await p.click(OK); assert.match(await p.$eval('#uf-rename-msg', (e) => e.textContent), /Enter a name/);
    await p.fill('#uf-rename-input', 'x'.repeat(121)); await p.click(OK); assert.match(await p.$eval('#uf-rename-msg', (e) => e.textContent), /at most 120/); assert.equal((await n()).length, 0);
    await p.fill('#uf-rename-input', 'Alpha Studio'); await p.click(OK); await noOverlay(p); assert.equal((await n()).length, 0, 'unchanged name sends nothing');
    await p.click('[data-act="rename"]'); await p.fill('#uf-rename-input', '  <img src=x onerror="window.__xss=1">   Co  '); await p.click(OK); await noOverlay(p);
    await p.waitForFunction(() => /\bco\b/i.test(document.querySelector("#uf-root .toolbar h3").innerText));
    assert.deepEqual((await n()).map((x) => x.params), [{ p_creator_id: A, p_name: '<img src=x onerror="window.__xss=1"> Co' }]);
    assert.equal(await p.evaluate(() => window.__xss), undefined); assert.equal(await p.$('#uf-root img'), null); assert.match(await toasts(p), /Contributor renamed/); assert.deepEqual(t.errors, []); await p.context().close();
  });
  await run('server refusals are shown as errors, never as success (no_profile, name_too_long, bad_request)', async () => {
    for (const code of ['no_profile', 'name_too_long', 'bad_request']) {
      const t = await open(mk({ forceCode: code }), A); const p = t.page;
      await p.click('[data-act="disable"]'); await p.click(OK); await p.waitForFunction(() => document.querySelector('#toasts .toast.err'));
      const s = await toasts(p); assert.doesNotMatch(s, /Contributor disabled/); assert.ok(s.length > 10); await p.context().close();
    }
  });
  await run('delete with an ACTIVE dataset: only a Close button, explains Archive first, no delete call', async () => {
    const t = await open(mk(), A); const p = t.page; await p.click('[data-act="delete-contributor"]'); await p.waitForSelector('.overlay');
    assert.match(await p.$eval('.overlay', (e) => e.innerText), /ACTIVE dataset \(version 2\).*archive it first/s); assert.equal(await p.$$eval('.overlay .foot button', (b) => b.length), 1);
    assert.equal(await p.$('#uf-cdel-input'), null); assert.equal((await calls(p, 'admin_unified_contributor_delete')).length, 0); await p.context().close();
  });
  await run('delete: counts shown; blocked without backup, with a wrong id; backup exports EVERY version; then ONE call with the typed id; contributor gone, other data kept', async () => {
    const t = await open(mk(), B); const p = t.page; await p.click('[data-act="delete-contributor"]'); await p.waitForSelector('#uf-cdel-input');
    const txt = await p.$eval('.overlay', (e) => e.innerText); assert.match(txt, /2 stored versions \(including the pending candidate\), 16 items/); assert.match(txt, /download history .* import log/s); assert.match(txt, /Other contributors are not touched/);
    const del = () => calls(p, 'admin_unified_contributor_delete');
    await p.fill('#uf-cdel-input', B); await p.click(OK); assert.match(await p.$eval('#uf-cdel-msg', (e) => e.textContent), /backup first/); assert.equal((await del()).length, 0);
    await p.click('#uf-cdel-backup'); await p.waitForFunction(() => /Backup saved: 2 versions in 1 file/.test(document.querySelector('#uf-cdel-status').textContent));
    assert.equal(t.downloads.length, 1); assert.match(t.downloads[0], /^metazone-contributor-2000002-backup-\d{8}-\d{6}\.json$/);
    assert.deepEqual((await calls(p, 'admin_unified_export_dataset')).map((c) => c.params.p_id), [3, 4]);
    await p.fill('#uf-cdel-input', A); await p.click(OK); assert.match(await p.$eval('#uf-cdel-msg', (e) => e.textContent), /does not match/); assert.equal((await del()).length, 0);
    await p.fill('#uf-cdel-input', B); await p.click(OK); await p.waitForSelector('#uf-contributors-table');
    assert.deepEqual((await del()).map((c) => c.params), [{ p_creator_id: B, p_confirm: B }]);
    await p.waitForFunction(() => !document.querySelector('tr[data-creator="2000002"]')); assert.ok(await p.$('tr[data-creator="1000001"]')); assert.ok(await p.$('tr[data-creator="3000003"]'));
    assert.match(await toasts(p), /Contributor deleted/); assert.deepEqual(t.errors, []); await p.context().close();
  });
  await run('delete: server refusal (has_active_dataset after a race) is an error, the contributor stays', async () => {
    const t = await open(mk({ forceCode: 'has_active_dataset' }), B); const p = t.page; await p.click('[data-act="delete-contributor"]'); await p.waitForSelector('#uf-cdel-input');
    await p.click('#uf-cdel-backup'); await p.waitForFunction(() => /Backup saved/.test(document.querySelector('#uf-cdel-status').textContent));
    await p.fill('#uf-cdel-input', B); await p.click(OK); await p.waitForFunction(() => document.querySelector('#toasts .toast.err'));
    assert.match(await toasts(p), /ACTIVE dataset/); assert.doesNotMatch(await toasts(p), /Contributor deleted/); await p.context().close();
  });
  await run('delete: cancel at any point = no delete call', async () => {
    const t = await open(mk(), C); const p = t.page; await p.click('[data-act="delete-contributor"]'); await p.waitForSelector('#uf-cdel-input'); await p.click(CANCEL); await noOverlay(p);
    assert.equal((await calls(p, 'admin_unified_contributor_delete')).length, 0); await p.context().close();
  });
  await browser.close(); server.close();
  let bad = 0; for (const [l, r] of results) { console.log((r === 'PASS' ? 'ok   ' : 'FAIL ') + l + (r === 'PASS' ? '' : '  ' + r)); if (r !== 'PASS') bad++; }
  console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
