// v1.0.2 Part 6B focused browser check: the REAL admin.js / unified_admin.js / unified_logic.js in Chromium against a STUBBED supabase client that imitates the 0044
// answers of admin_unified_dataset_approve_all. UI behaviour only; NOT a SQL test and NOT a real Supabase test.
//   NODE_PATH=$(npm root -g) node test_ui/unified_approve_all.smoke.js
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
    if (S.delay[name]) await new Promise((r) => setTimeout(r, S.delay[name]));
    if (S.errors[name]) return { data: null, error: { message: S.errors[name] } };
    if (!h) return { data: null, error: { message: 'stub: no handler for ' + name } };
    return { data: h(params, S), error: null }; },
  storage: { from: () => ({}) },
}) };`;
const SRV_SRC = `(${function (cfg) {
  const S = { datasets: cfg.datasets, rpc: {}, answer: cfg.answer || null, errors: cfg.errors || {}, delay: cfg.delay || {} };
  S.rpc.admin_overview = () => ({}); S.rpc.admin_addon_tools_list = () => [];
  S.rpc.admin_unified_access_get_settings = () => ({ pending_requests: 0 });
  S.rpc.admin_unified_library_stats = () => ({ datasets: { candidate: S.datasets.filter((d) => d.status === 'candidate').length, active: 0, archived: 0 }, library_version: 1 });
  S.rpc.admin_unified_list_datasets = (p) => { const all = S.datasets.filter((d) => !p.p_status || d.status === p.p_status).map((d) => ({ ...d, profile_name: d.name || null, searched_at: '2026-11-01T00:00:00Z', created_at: '2026-11-02T00:00:00Z', note: '' }));
    return { total: cfg.fakeTotal || all.length, limit: 200, offset: 0, rows: all }; };
  S.rpc.admin_unified_dataset_approve_all = (p) => { const ok = []; const failed = [];
    for (const id of p.p_ids) { const d = S.datasets.find((x) => x.id === id);
      if (S.answer && S.answer.failIds && S.answer.failIds.includes(id)) failed.push({ id, code: 'collision', reason: 'Collision: 1 asset id(s) already belong to another contributor\'s active dataset; nothing changed.', count: 1, assets: [{ asset_id: '6000001', creator_id: '3000003' }] });
      else { d.status = 'active'; ok.push(id); } }
    return { ok: true, approved: ok.length, approved_ids: ok, failed, requested: p.p_ids.length, order: 'oldest_first', has_more: !!(S.answer && S.answer.hasMore), library_version: 2 }; };
  window.__SRV__ = S;
}})`;
const cand = (id, cid, name, v, n) => ({ id, creator_id: cid, name, version: v, status: 'candidate', item_count: n });
const three = () => [cand(11, '1000001', 'Alpha Studio', 2, 50), cand(12, '2000002', 'Beta', 3, 7), cand(13, '3000003', null, 1, 9)];
(async () => {
  const server = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+$/, '/index.html'));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' }); fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch(); const results = [];
  const open = async (cfg, width) => {
    const context = await browser.newContext({ viewport: { width: width || 1400, height: 1000 } }); const page = await context.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/vendor/supabase.js', (r) => r.fulfill({ contentType: 'text/javascript', body: STUB }));
    await page.addInitScript(`(${SRV_SRC})(${JSON.stringify(cfg)})`);
    await page.goto(url); await page.waitForSelector('.nav button[data-tab="unified"]', { state: 'attached' });
    if ((width || 1400) < 1180) await page.click('#btn-menu');                       // narrow layout: the left menu opens from the menu button
    await page.click('.nav button[data-tab="unified"]');
    await page.waitForSelector('#uf-root button[data-view="review"]'); await page.click('#uf-root button[data-view="review"]');
    await page.waitForFunction(() => document.querySelector('#uf-review-table, #uf-root .panel h3'));
    return { page, errors };
  };
  const calls = (page, n) => page.evaluate((n) => window.__calls.filter((c) => c.name === n), n);
  const toasts = (page) => page.$$eval('#toasts .toast', (e) => e.map((x) => x.innerText)).then((t) => t.join('|'));
  const noOverlay = (page) => page.waitForFunction(() => !document.querySelector('.overlay'));
  const run = async (l, fn) => { try { await fn(); results.push([l, 'PASS']); } catch (e) { results.push([l, 'FAIL ' + e.message]); } };
  const OK = '.overlay .foot button:last-child', CANCEL = '.overlay .foot button:first-child';
  const tabCount = (page) => page.$eval('#uf-root button[data-view="review"]', (b) => (b.querySelector('.uf-count') || { textContent: '' }).textContent);

  await run('no candidates: "Nothing to review", no Approve all button', async () => {
    const t = await open({ datasets: [] }); assert.equal(await t.page.$('#uf-approve-all'), null); assert.match(await t.page.$eval('#uf-root', (e) => e.innerText), /Nothing to review/); assert.deepEqual(t.errors, []); await t.page.context().close();
  });
  await run('3 candidates: button shows the count; dialog lists them and explains replace / oldest first; Cancel = NO call', async () => {
    const t = await open({ datasets: three() }); const p = t.page;
    assert.equal((await p.$eval('#uf-approve-all', (e) => e.innerText)).trim(), 'Approve all (3)'); assert.equal(await tabCount(p), '3');
    await p.click('#uf-approve-all'); await p.waitForSelector('#uf-approve-all-dialog'); if (process.env.MZ_SHOTS) await p.waitForTimeout(400).then(() => p.screenshot({ path: process.env.MZ_SHOTS + '/dialog_1400.png' }));   // optional screenshots (dev only)
    const txt = await p.$eval('#uf-approve-all-dialog', (e) => e.innerText);
    assert.match(txt, /Approve 3 candidates\?.*ACTIVE dataset.*archived and removed.*same step/s); assert.match(txt, /oldest first.*same asset id.*older one is approved/s);
    assert.equal((await p.$$('#uf-approve-list li')).length, 3); assert.match(txt, /Alpha Studio \(1000001\), version 2, 50 items/); assert.match(txt, /3000003, version 1, 9 items/);
    await p.click(CANCEL); await noOverlay(p); assert.equal((await calls(p, 'admin_unified_dataset_approve_all')).length, 0); assert.deepEqual(t.errors, []); await p.context().close();
  });
  await run('confirm: exactly ONE call with the 3 listed ids and the note; all approved -> toast only, queue empty, badge gone', async () => {
    const t = await open({ datasets: three() }); const p = t.page;
    await p.click('#uf-approve-all'); await p.waitForSelector('#uf-note-input'); await p.fill('#uf-note-input', '  Dec batch '); await p.click(OK);
    await p.waitForFunction(() => document.querySelector('#toasts .toast'));
    const c = await calls(p, 'admin_unified_dataset_approve_all'); assert.equal(c.length, 1); assert.deepEqual(c[0].params, { p_ids: [11, 12, 13], p_note: 'Dec batch' });
    assert.match(await toasts(p), /3 candidates approved\./); assert.equal(await p.$('#uf-approve-all-result'), null);
    await p.waitForFunction(() => /Nothing to review/.test(document.querySelector('#uf-root').innerText)); assert.equal(await p.$('#uf-approve-all'), null);
    assert.equal(await tabCount(p), ''); assert.deepEqual(t.errors, []); await p.context().close();
  });
  await run('partial answer: "2 approved, 1 failed", result dialog shows who / why / the colliding assets; the failed one stays in the queue and the badge says 1', async () => {
    const t = await open({ datasets: three(), answer: { failIds: [12] } }); const p = t.page;
    await p.click('#uf-approve-all'); await p.waitForSelector(OK); await p.click(OK); await p.waitForSelector('#uf-approve-all-result');
    const txt = await p.$eval('#uf-approve-all-result', (e) => e.innerText);
    if (process.env.MZ_SHOTS) await p.waitForTimeout(400).then(() => p.screenshot({ path: process.env.MZ_SHOTS + '/result_1400.png' }));
    assert.match(txt, /2 approved, 1 failed\./); assert.match(txt, /Beta/); assert.match(txt, /v3/); assert.match(txt, /Collision: 1 asset id\(s\)/); assert.match(txt, /6000001/); assert.match(txt, /3000003/);
    assert.match(await toasts(p), /2 approved, 1 failed/);
    await p.click(OK); await noOverlay(p);
    await p.waitForFunction(() => document.querySelectorAll('#uf-review-table tbody tr').length === 1);
    assert.equal((await p.$eval('#uf-approve-all', (e) => e.innerText)).trim(), 'Approve all (1)'); assert.equal(await tabCount(p), '1'); assert.deepEqual(t.errors, []); await p.context().close();
  });
  await run('has_more: the result says more candidates are waiting', async () => {
    const t = await open({ datasets: three(), answer: { hasMore: true } }); const p = t.page;
    await p.click('#uf-approve-all'); await p.waitForSelector(OK); await p.click(OK); await p.waitForFunction(() => document.querySelector('#toasts .toast'));
    assert.match(await toasts(p), /3 candidates approved\. More candidates are waiting/); await p.context().close();
  });
  await run('queue shows fewer than the total: the dialog and the page say only the listed ones are approved', async () => {
    const t = await open({ datasets: three(), fakeTotal: 450 }); const p = t.page;
    assert.match(await p.$eval('#uf-root', (e) => e.innerText), /Showing 3 of 450 candidates/);
    await p.click('#uf-approve-all'); await p.waitForSelector('#uf-approve-all-dialog'); assert.match(await p.$eval('#uf-approve-all-dialog', (e) => e.innerText), /lists 3 of 450.*Only the 3 listed/s);
    await p.click(CANCEL); await p.context().close();
  });
  await run('double click: while the call runs the button is inert; still exactly ONE call', async () => {
    const t = await open({ datasets: three(), delay: { admin_unified_dataset_approve_all: 700 } }); const p = t.page;
    await p.click('#uf-approve-all'); await p.waitForSelector(OK); await p.click(OK);
    await p.waitForFunction(() => document.querySelector('#uf-root').classList.contains('uf-busy'));
    await p.click('#uf-approve-all', { force: true }).catch(() => {}); await p.waitForTimeout(100); assert.equal(await p.$('.overlay'), null, 'no second dialog while busy');
    await p.waitForFunction(() => /Nothing to review/.test(document.querySelector('#uf-root').innerText));
    assert.equal((await calls(p, 'admin_unified_dataset_approve_all')).length, 1); await p.context().close();
  });
  await run('0044 not installed: the toast names the migration, nothing is claimed approved, the queue is unchanged', async () => {
    const t = await open({ datasets: three(), errors: { admin_unified_dataset_approve_all: 'Could not find the function public.admin_unified_dataset_approve_all(p_ids, p_note) in the schema cache' } }); const p = t.page;
    await p.click('#uf-approve-all'); await p.waitForSelector(OK); await p.click(OK); await p.waitForFunction(() => document.querySelector('#toasts .toast.err'));
    assert.match(await toasts(p), /0044_unified_search_approve_all\.sql/); assert.doesNotMatch(await toasts(p), /candidates? approved\./);
    assert.equal((await p.$eval('#uf-approve-all', (e) => e.innerText)).trim(), 'Approve all (3)'); await p.context().close();
  });
  await run('narrow screen 360 px: button and dialog fit without horizontal overflow', async () => {
    const t = await open({ datasets: three() }, 360); const p = t.page; await p.click('#uf-approve-all'); await p.waitForSelector('#uf-approve-all-dialog');
    if (process.env.MZ_SHOTS) await p.waitForTimeout(400).then(() => p.screenshot({ path: process.env.MZ_SHOTS + '/dialog_360.png' }));
    const w = await p.evaluate(() => { const m = document.querySelector('.overlay .modal').getBoundingClientRect(); return { right: m.right, vw: window.innerWidth }; }); assert.ok(w.right <= w.vw + 1, JSON.stringify(w));
    await p.context().close();
  });
  await browser.close(); server.close();
  let bad = 0; for (const [l, r] of results) { console.log((r === 'PASS' ? 'ok   ' : 'FAIL ') + l + (r === 'PASS' ? '' : '  ' + r)); if (r !== 'PASS') bad++; }
  console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
