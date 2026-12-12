// v1.0.2 Part 9 focused browser check: the REAL admin.js / addon_tools_admin.js / addon_tools_logic.js in Chromium against a STUBBED supabase client (rpc + storage)
// and a STUBBED Edge Function (window.fetch). UI behaviour only; NOT a Storage / SQL test and NOT a real Supabase test.
//   NODE_PATH=$(npm root -g) node test_ui/addon_tools_leftover.smoke.js
'use strict';
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { chromium } = require('playwright');
const ROOT = process.env.MZ_ADMIN_ROOT || path.resolve(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const STUB = `
window.__calls = []; window.__storage = []; window.__edge = [];
window.supabase = { createClient: () => ({
  auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), getSession: async () => ({ data: { session: { user: { email: 'admin@test' }, access_token: 'aaaa.bbbb.cccc' } } }), signOut: async () => ({}), signInWithOAuth: async () => ({}) },
  rpc: async (name, params) => { window.__calls.push({ name, params }); const S = window.__SRV__; const h = S.rpc[name];
    if (!h) return { data: null, error: { message: 'stub: no handler for ' + name } };
    if (h.error) return { data: null, error: { message: h.error } };
    return { data: h.fn(params, S), error: null }; },
  storage: { from: (bucket) => ({
    list: async (dir, o) => { const S = window.__SRV__; window.__storage.push({ op: 'list', bucket, dir, search: o && o.search });
      if (S.listFail && (S.listFail === '*' || S.listFail === dir)) return { data: null, error: { message: 'storage list failed' } };
      let rows = (S.tree[dir] || []).slice(); if (o && o.search) rows = rows.filter((x) => x.name.includes(o.search));
      return { data: rows.slice(o.offset || 0, (o.offset || 0) + (o.limit || 100)), error: null }; },
    remove: async (paths) => { const S = window.__SRV__; window.__storage.push({ op: 'remove', bucket, paths: paths.slice() }); const done = [];
      for (const p of paths) { if (S.removeFail && S.removeFail.includes(p)) continue; const i = p.lastIndexOf('/'); const d = p.slice(0, i), f = p.slice(i + 1); const a = S.tree[d] || []; const k = a.findIndex((x) => x.name === f); if (k >= 0) { a.splice(k, 1); done.push({ name: p }); } }
      return { data: done, error: null }; },
  }) },
}) };`;
const SRV_SRC = `(${function (cfg) {
  const S = { tree: cfg.tree, tools: cfg.tools, listFail: cfg.listFail || null, removeFail: cfg.removeFail || [], edgeMode: cfg.edgeMode || 'stale', rpc: {}, registryReads: 0 };
  S.rpc.admin_overview = { fn: () => ({}) };
  S.rpc.admin_addon_tools_list = cfg.listRpcError ? { error: cfg.listRpcError } : { fn: () => {
    S.registryReads++;
    if (cfg.raceAfter && S.registryReads > cfg.raceAfter) { const t = S.tools[0]; if (!t.releases.some((r) => r.storage_path === cfg.racePath)) t.releases.push({ release_id: 'aaaaaaaa-0000-4000-8000-0000000000ff', version: '9.9.9', seq: 9, revoked: false, storage_path: cfg.racePath, zip_sha256: 'f'.repeat(64) }); }
    return JSON.parse(JSON.stringify(S.tools)); } };
  S.rpc.admin_addon_tools_list_audit = { fn: () => [] };
  S.rpc.admin_addon_tools_get_developer_settings = { fn: () => ({ enabled: false, allow_free: false, allow_premium: false, updated_at: null, updated_by_email: null, overrides_on: 0, overrides_off: 0 }) };
  S.rpc.admin_addon_tools_developer_request_summary = { fn: () => ({ pending_count: 0, newest: [] }) };
  S.rpc.admin_addon_tools_delete_tool = { fn: (p) => { const t = S.tools.find((x) => x.tool_id === p.p_tool_id); S.tools = S.tools.filter((x) => x !== t); return { ok: true, releases: t.releases.length, paths: t.releases.map((r) => r.storage_path) }; } };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (u, init) => {
    if (!String(u).includes('/functions/v1/addon-tools-publish')) return realFetch(u, init);
    const isForm = init && init.body instanceof FormData; const json = !isForm && init && init.body ? JSON.parse(init.body) : null;
    window.__edge.push({ kind: isForm ? 'publish' : json && json.action, json });
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const PATH = 'hello-tool/1.3.0/hello-tool-1.3.0.zip';
    if (json && json.action === 'recover_orphan') return reply(200, { ok: true, action: 'recover_orphan', result: 'deleted', storage_path: PATH });
    if (S.edgeMode === 'stale') return reply(409, { ok: false, error: { code: 'stale_package', message: 'A leftover file is in Storage at ' + PATH + ' but no release uses it.' }, storage: { uploaded: true, path: PATH, registered: false } });
    if (S.edgeMode === 'dup') return reply(409, { ok: false, error: { code: 'package_exists', message: 'A package already exists in Storage at ' + PATH + '. It is never overwritten; publish a new, higher version.' }, release: { release_id: 'x', tool_id: 'hello-tool', version: '1.3.0' }, storage: { uploaded: true, path: PATH, registered: true } });
    if (S.edgeMode === 'unknown') return reply(409, { ok: false, error: { code: 'package_exists', message: 'A package already exists in Storage at ' + PATH + '.' }, lookup: 'lookup_unavailable' });
    S.tools[0].releases.push({ release_id: 'bbbbbbbb-0000-4000-8000-000000000002', version: '1.3.0', seq: 2, revoked: false, storage_path: PATH, zip_sha256: 'c'.repeat(64) });
    return reply(200, { ok: true, action: 'publish', release: { release_id: 'bbbbbbbb-0000-4000-8000-000000000002', tool_id: 'hello-tool', version: '1.3.0', seq: 2, storage_path: PATH, zip_sha256: 'c'.repeat(64), zip_size: 20, key_id: 'mz-tools-1', offered: false }, file_count: 2, metadata: { source: 'signed_manifest', author: 'a', category: '', tags: [], icon: '' }, warnings: [], warning_count: 0 });
  };
  window.__SRV__ = S;
}})`;

const OLD = '2020-01-01T00:00:00Z';
const file = (name, at, size) => ({ name, id: 'id-' + name, updated_at: at || OLD, created_at: at || OLD, metadata: { size: size || 1000 } });
const folder = (name) => ({ name, id: null });
const REG_PATH = 'hello-tool/1.2.0/hello-tool-1.2.0.zip';
const mkTools = () => [{ tool_id: 'hello-tool', name: 'Hello Tool', revision: 3, published: true, enabled: true, access_free: true, access_premium: true, current_release_id: 'aaaaaaaa-0000-4000-8000-000000000001', previous_release_id: null,
  force_update_below: null, rollback: null, user_access: [], updated_at: '2026-11-01T00:00:00Z', releases: [{ release_id: 'aaaaaaaa-0000-4000-8000-000000000001', version: '1.2.0', seq: 1, revoked: false, storage_path: REG_PATH, zip_sha256: 'a'.repeat(64), zip_size: 1000 }] }];
const mkTree = (fresh) => ({
  '': [folder('hello-tool'), folder('abgpro'), folder('newtool'), file('.emptyFolderPlaceholder')],
  'hello-tool': [folder('1.2.0')], 'hello-tool/1.2.0': [file('hello-tool-1.2.0.zip')],
  'abgpro': [folder('1.0.2')], 'abgpro/1.0.2': [file('abgpro-1.0.2.zip', OLD, 2048)],
  'newtool': [folder('1.0.0'), folder('0.9.0')], 'newtool/1.0.0': [file('newtool-1.0.0.zip', fresh, 10)], 'newtool/0.9.0': [file('newtool-0.9.0.zip', OLD, 10), file('stray.bin', OLD, 3)],
});

(async () => {
  const server = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+$/, '/index.html'));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' }); fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch(); const results = [];
  const open = async (over, width) => {
    const cfg = { tree: mkTree(new Date().toISOString()), tools: mkTools(), ...over };
    const page = await browser.newPage({ viewport: { width: width || 1400, height: 1000 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/vendor/supabase.js', (r) => r.fulfill({ contentType: 'text/javascript', body: STUB }));
    await page.addInitScript(`(${SRV_SRC})(${JSON.stringify(cfg)})`);
    await page.goto(url); await page.waitForSelector('.nav button[data-tab="addontools"]', { state: 'attached' });
    if ((width || 1400) < 1180) await page.click('#btn-menu');
    await page.click('.nav button[data-tab="addontools"]'); await page.waitForSelector('#at-root .toolbar');
    return { page, errors };
  };
  const calls = (page, n) => page.evaluate((n) => window.__calls.filter((c) => c.name === n), n);
  const stor = (page, op) => page.evaluate((op) => window.__storage.filter((c) => c.op === op), op);
  const edge = (page) => page.evaluate(() => window.__edge);
  const toasts = (page) => page.$$eval('#toasts .toast', (e) => e.map((x) => x.innerText)).then((t) => t.join('|'));
  const top = (page) => page.locator('.overlay').last();
  const run = async (l, fn) => { try { await fn(); results.push([l, 'PASS']); } catch (e) { results.push([l, 'FAIL ' + e.message]); } };
  const openCleanup = async (p) => { await p.click('#at-cleanup'); await p.waitForSelector('#at-left-summary, #at-left-error'); };
  const paths = (p) => p.$$eval('#at-left-list li', (l) => l.map((x) => x.dataset.path));
  const NEW_P = 'newtool/1.0.0/newtool-1.0.0.zip', A_P = 'abgpro/1.0.2/abgpro-1.0.2.zip', B_P = 'newtool/0.9.0/newtool-0.9.0.zip', S_P = 'newtool/0.9.0/stray.bin';

  await run('toolbar button; scan lists only unregistered files, hides placeholders; nothing is pre-ticked; very new file cannot be ticked; no removal yet', async () => {
    const { page: p, errors } = await open({});
    assert.equal((await p.$eval('#at-cleanup', (e) => e.innerText)).trim(), 'Clean leftover files');
    await openCleanup(p);
    assert.doesNotMatch(await p.$eval('#at-leftover', (e) => e.innerText), /\bnull\b|undefined/);              // a null passed to replaceChildren() is printed as text
    assert.match(await p.$eval('#at-left-summary', (e) => e.innerText), /5 files in storage · 1 used by releases · 4 leftover/);
    assert.deepEqual(await paths(p), [A_P, NEW_P, B_P, S_P].sort());
    assert.equal(await p.$$eval('#at-left-list input:checked', (e) => e.length), 0);
    assert.equal(await p.$eval(`#at-left-list input[data-path="${NEW_P}"]`, (e) => e.disabled), true);
    assert.match(await p.$eval('#at-leftover', (e) => e.innerText), /too new to remove/);
    assert.equal(await p.$eval('#at-left-remove', (e) => e.disabled), true);
    if (process.env.MZ_SHOTS) await p.screenshot({ path: process.env.MZ_SHOTS + '/leftover_1400.png' });          // optional screenshot (dev only)
    assert.equal((await stor(p, 'remove')).length, 0);
    assert.ok((await stor(p, 'list')).every((c) => c.bucket === 'addon-tools'));
    assert.deepEqual(errors, []); await p.close();
  });
  await run('Select all ticks only the removable files; confirmation lists them; Cancel removes nothing', async () => {
    const { page: p } = await open({}); await openCleanup(p);
    await p.click('#at-left-all'); assert.equal(await p.$$eval('#at-left-list input:checked', (e) => e.length), 3);
    assert.equal(await p.$eval(`#at-left-list input[data-path="${NEW_P}"]`, (e) => e.checked), false);
    assert.equal((await p.$eval('#at-left-remove', (e) => e.innerText)).trim(), 'Remove 3 selected');
    await p.click('#at-left-remove'); await p.waitForSelector('#at-left-confirm');
    const t = await p.$eval('#at-left-confirm', (e) => e.innerText); assert.match(t, /no release uses them/); assert.match(t, /No release, tool or other database record is changed/); for (const x of [A_P, B_P, S_P]) assert.ok(t.includes(x));
    await top(p).locator('.foot .btn').first().click(); await p.waitForFunction(() => !document.querySelector('#at-left-confirm'));
    assert.equal((await stor(p, 'remove')).length, 0); await p.close();
  });
  await run('confirm: registry is read AGAIN, only the ticked files go in ONE remove call, rescan shows the rest; no database write', async () => {
    const { page: p } = await open({}); await openCleanup(p);
    await p.click(`#at-left-list input[data-path="${A_P}"]`); await p.click(`#at-left-list input[data-path="${S_P}"]`);
    const readsBefore = (await calls(p, 'admin_addon_tools_list')).length;
    await p.click('#at-left-remove'); await p.waitForSelector('#at-left-confirm'); await top(p).locator('.foot .btn.danger').click();
    await p.waitForFunction(() => document.querySelector('#toasts .toast'));
    const rm = await stor(p, 'remove'); assert.equal(rm.length, 1); assert.deepEqual(rm[0].paths.sort(), [A_P, S_P].sort());
    assert.ok((await calls(p, 'admin_addon_tools_list')).length >= readsBefore + 2, 'registry re-read before removing and again for the rescan');
    assert.match(await toasts(p), /2 leftover files removed/);
    await p.waitForSelector('#at-left-summary'); assert.deepEqual(await paths(p), [NEW_P, B_P].sort());
    assert.deepEqual((await p.evaluate(() => window.__calls.map((c) => c.name))).filter((n) => /delete|register|set_current|state|upsert|publish/.test(n) && n !== 'admin_addon_tools_list'), []);
    await p.close();
  });
  await run('a file a release started using between scan and removal is NOT removed and is reported', async () => {
    const { page: p } = await open({ raceAfter: 2, racePath: B_P }); await openCleanup(p);
    assert.ok((await paths(p)).includes(B_P), 'at scan time the file is still a leftover');
    await p.click('#at-left-all'); await p.click('#at-left-remove'); await p.waitForSelector('#at-left-confirm'); await top(p).locator('.foot .btn.danger').click();
    await p.waitForFunction(() => document.querySelector('#toasts .toast'));
    const rm = await stor(p, 'remove'); assert.equal(rm.length, 1); assert.ok(!rm[0].paths.includes(B_P), 'the now-registered file was not removed'); assert.deepEqual(rm[0].paths.sort(), [A_P, S_P].sort());
    assert.match(await toasts(p), /1 kept because a release uses it now/); await p.close();
  });
  await run('storage listing fails -> an error and NO removal is offered; release list fails -> same; nothing is removed', async () => {
    let t = await open({ listFail: 'abgpro' }); await openCleanup(t.page);
    assert.match(await t.page.$eval('#at-left-error', (e) => e.innerText), /could not be listed completely/); assert.equal(await t.page.$('#at-left-remove'), null); assert.equal(await t.page.$('#at-left-list'), null); await t.page.close();
    t = await open({ listRpcError: 'permission denied' }); await t.page.click('#at-cleanup'); await t.page.waitForSelector('#at-left-error');
    assert.match(await t.page.$eval('#at-left-error', (e) => e.innerText), /release list could not be read/); assert.equal(await t.page.$('#at-left-remove'), null); assert.equal((await stor(t.page, 'remove')).length, 0); await t.page.close();
  });
  await run('nothing to clean: says so, no remove button', async () => {
    const { page: p } = await open({ tree: { '': [folder('hello-tool')], 'hello-tool': [folder('1.2.0')], 'hello-tool/1.2.0': [file('hello-tool-1.2.0.zip')] } }); await openCleanup(p);
    assert.doesNotMatch(await p.$eval('#at-leftover', (e) => e.innerText), /\bnull\b|undefined/);
    assert.match(await p.$eval('#at-leftover', (e) => e.innerText), /No leftover files/); assert.equal(await p.$('#at-left-remove'), null); await p.close();
  });
  await run('narrow screen (360 px): dialog has no horizontal page overflow', async () => {
    const { page: p } = await open({}, 360); await openCleanup(p);
    if (process.env.MZ_SHOTS) await p.waitForTimeout(500).then(() => p.screenshot({ path: process.env.MZ_SHOTS + '/leftover_360.png' }));
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true); await p.close();
  });

  const upload = async (p) => {
    await p.click('#at-upload'); await p.waitForSelector('#at-pub-tool'); await p.selectOption('#at-pub-tool', 'hello-tool');
    await p.setInputFiles('#at-pub-file', { name: 'hello.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\u0003\u0004fake') }); await p.click('#at-pub-go'); await p.waitForSelector('#at-pub-fail, #at-pub-result .at-okline');
  };
  await run('publish -> stale file: clear message and "Remove uploaded file"; removing calls recover_orphan once and returns to the form', async () => {
    const { page: p, errors } = await open({ edgeMode: 'stale' }); await upload(p);
    const t = await p.$eval('#at-pub-result', (e) => e.innerText); assert.match(t, /leftover file/i); assert.match(t, /no release uses it/i); assert.match(t, /upload again/i);
    await p.waitForSelector('#at-pub-recover'); await p.click('#at-pub-recover');
    await top(p).locator('.foot .btn.danger').click(); await p.waitForFunction(() => document.querySelector('#toasts .toast'));
    assert.match(await toasts(p), /Uploaded file removed\. You can upload again/);
    const rc = (await edge(p)).filter((e) => e.kind === 'recover_orphan'); assert.equal(rc.length, 1); assert.deepEqual(rc[0].json, { action: 'recover_orphan', tool_id: 'hello-tool', version: '1.3.0' });
    await p.waitForFunction(() => !document.querySelector('#at-pub-form').hidden); assert.deepEqual(errors, []); await p.close();
  });
  await run('publish -> genuine duplicate (registered) or unknown registry: hard message, NO "Remove uploaded file"', async () => {
    for (const edgeMode of ['dup', 'unknown']) {
      const { page: p } = await open({ edgeMode }); await upload(p);
      assert.match(await p.$eval('#at-pub-fail', (e) => e.innerText), /already exists|never overwritten/i); assert.equal(await p.$('#at-pub-recover'), null, edgeMode);
      assert.equal((await edge(p)).filter((e) => e.kind === 'recover_orphan').length, 0); await p.close();
    }
  });
  await run('successful publish refreshes the tool list from the server (version 1.3.0 appears in the list view)', async () => {
    const { page: p } = await open({ edgeMode: 'ok' }); const before = (await calls(p, 'admin_addon_tools_list')).length; await upload(p);
    assert.match(await p.$eval('#at-pub-result', (e) => e.innerText), /was validated, signed and registered/);
    await p.waitForFunction((n) => window.__calls.filter((c) => c.name === 'admin_addon_tools_list').length > n, before);
    await p.click('#at-pub-result .btn:last-child'); await p.waitForFunction(() => !document.querySelector('#at-pub-result'));
    await p.click('[data-act="manage"]'); await p.click('[data-dtab="releases"]');
    assert.match(await p.$eval('#at-root', (e) => e.innerText), /1\.3\.0/); await p.close();
  });
  await run('delete tool with a file that cannot be removed: honest toast + "File cleanup incomplete" dialog listing the path, with Retry', async () => {
    const BAD = REG_PATH;
    const { page: p } = await open({ removeFail: [BAD] });
    await p.click('[data-act="delete"]'); await p.fill('#at-delete-confirm', 'hello-tool'); await top(p).locator('.foot .btn.danger').click();
    await p.waitForSelector('#at-failed-paths');
    assert.match(await p.$eval('#at-failed-paths', (e) => e.innerText), /hello-tool\/1\.2\.0\/hello-tool-1\.2\.0\.zip/);
    assert.match(await toasts(p), /database record deleted.*1 could not be removed/s);
    assert.match(await top(p).innerText(), /Retry file cleanup/); assert.equal((await calls(p, 'admin_addon_tools_delete_tool')).length, 1); await p.close();
  });

  await browser.close(); server.close();
  let fail = 0; for (const [l, r] of results) { console.log((r === 'PASS' ? 'PASS  ' : 'FAIL  ') + l + (r === 'PASS' ? '' : '\n      ' + r)); if (r !== 'PASS') fail++; }
  console.log(`\n${results.length - fail}/${results.length} passed`); process.exit(fail ? 1 : 0);
})();
