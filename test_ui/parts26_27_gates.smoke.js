// V5 Part 28 (TEST ONLY): Admin typed gates of Part 26 (Restore Default Providers -> `restore`) and Part 27 (permanent Delete in Removed Providers & Models),
// checked at 1920x1080, 1280x720 and 360x800 against the SAME stubbed Supabase client the removed_providers smoke uses (its STUB text is read from that file, not copied).
// Proves page behaviour only: not SQL 0046, not a live project. Optional screenshots: EVIDENCE_DIR=dir
//   NODE_PATH=$(npm root -g) PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers node test_ui/parts26_27_gates.smoke.js
'use strict';
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { chromium } = require('playwright');
const ROOT = path.resolve(__dirname, '..');
const EV = process.env.EVIDENCE_DIR || '';
if (EV) fs.mkdirSync(EV, { recursive: true });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const src = fs.readFileSync(path.join(__dirname, 'removed_providers.smoke.js'), 'utf8');
const a = src.indexOf('const STUB = `') + 'const STUB = `'.length, z = src.indexOf('`;\n(async');
assert.ok(a > 20 && z > a, 'could not read the shared STUB');
// the shared stub has no restore-defaults handler; add one that only reports (nothing is restored in this test)
const STUB = src.slice(a, z) + "\nH.admin_restore_default_ai_catalog = () => ({ restored_providers: 0, restored_models: 0, providers: [], models: [], catalog: catalog() });";
const SIZES = [[1920, 1080], [1280, 720], [360, 800]];
let n = 0; const ok = (m) => { n++; console.log('ok   ' + m); };
(async () => {
  const server = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+$/, '/index.html'));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' }); fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  try {
    for (const [w, h] of SIZES) {
      const T = `[${w}x${h}] `;
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = []; page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/vendor/supabase.js', (r) => r.fulfill({ contentType: 'text/javascript', body: STUB }));
      await page.addInitScript((d) => { window.__STUB__ = d; }, {});
      await page.goto(url); await page.waitForSelector('.nav button[data-tab="ai"]');
      if (w <= 760) { await page.click('#btn-menu'); await page.waitForTimeout(250); }          // phone width: the left navigation is an off-canvas menu
      await page.click('.nav button[data-tab="ai"]'); await page.waitForSelector('#ai-removed');
      const calls = async (name) => (await page.evaluate(() => window.__calls.map((c) => c.name))).filter((x) => x === name).length;
      const dlg = page.locator('.overlay[role="dialog"]');
      const shot = async (name) => { if (EV) { await page.waitForTimeout(200); await page.screenshot({ path: path.join(EV, `${name}_${w}.png`) }); } };
      const inView = async (sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; }, sel);
      const noSideways = async () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);

      // ---------------- Part 26: Restore Default Providers
      await page.click('#ai-restore-defaults'); await dlg.waitFor(); await page.waitForTimeout(150);
      const go = page.locator('#ai-restore-go'), box = page.locator('#ai-restore-confirm');
      assert.equal(await go.isDisabled(), true, T + 'Restore starts disabled'); ok(T + 'Part 26: Restore disabled on open');
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'ai-restore-cancel'); ok(T + 'Part 26: default focus is Cancel');
      assert.match(await dlg.innerText(), /Warning/); ok(T + 'Part 26: warning text present');
      await shot('Part28_p26_restore_empty');
      for (const wrong of ['restor', 'restore now', 'rest ore', '']) { await box.fill(wrong); assert.equal(await go.isDisabled(), true, 'disabled for "' + wrong + '"'); }
      ok(T + 'Part 26: wrong words and empty keep Restore disabled');
      await box.fill('RESTORE '); assert.equal(await go.isDisabled(), false); ok(T + 'Part 26: "RESTORE " (case + trailing space) enables');
      assert.equal(await inView('#ai-restore-go') && await inView('#ai-restore-cancel'), true, T + 'dialog buttons inside the viewport'); ok(T + 'Part 26: dialog buttons stay in view');
      await shot('Part28_p26_restore_typed');
      await box.fill(''); await page.keyboard.press('Escape'); await page.waitForTimeout(100);
      assert.equal(await dlg.count(), 0); assert.equal(await calls('admin_restore_default_ai_catalog'), 0); ok(T + 'Part 26: Esc closes, no RPC');
      await page.click('#ai-restore-defaults'); await dlg.waitFor(); await box.focus(); await page.keyboard.press('Enter'); await page.waitForTimeout(100);
      assert.equal(await dlg.count(), 1); assert.equal(await calls('admin_restore_default_ai_catalog'), 0); ok(T + 'Part 26: Enter on an empty box does nothing');
      await page.mouse.click(2, 2); await page.waitForTimeout(100); assert.equal(await dlg.count(), 0); assert.equal(await calls('admin_restore_default_ai_catalog'), 0); ok(T + 'Part 26: click outside closes, no RPC');
      await page.click('#ai-restore-defaults'); await dlg.waitFor(); await page.fill('#ai-restore-confirm', 'restore'); await page.click('#ai-restore-go'); await page.waitForTimeout(300);
      assert.equal(await calls('admin_restore_default_ai_catalog'), 1); ok(T + 'Part 26: correct word -> exactly one RPC');
      await page.keyboard.press('Escape'); await page.waitForTimeout(100);                       // the summary dialog (kept by Part 26)
      if (await dlg.count()) { await dlg.locator('button').last().click(); await page.waitForTimeout(100); }

      // ---------------- Part 27: archive two items, then permanent Delete
      const act = async (sel) => { await page.click(sel); await dlg.locator('button', { hasText: /^Remove$/ }).click(); await page.waitForTimeout(200); };
      await page.addStyleTag({ content: '#ai-rows tbody[hidden]{display:table-row-group!important}#ai-rows tr[data-model],#ai-rows tr.pkgs{display:table-row!important}' });
      await act('#ai-rows tr[data-model="gpt-4o-mini"] button[data-act="delmodel"]'); await act('#ai-rows tr.prov[data-provider="Groq"] button[data-act="delete"]');
      assert.equal(await page.locator('#ai-rows button[data-act^="purge"]').count(), 0); ok(T + 'Part 27: no permanent Delete on the working list');
      await page.locator('#ai-removed').scrollIntoViewIfNeeded();
      const pbtn = page.locator('#ai-removed-providers tr[data-removed-provider="Groq"] button[data-act="purge-provider"]');
      assert.equal(await pbtn.count(), 1); assert.match(await pbtn.innerText(), /Delete/); ok(T + 'Part 27: Removed Providers row has a Delete button');
      assert.equal(await noSideways(), true); ok(T + 'Part 27: no sideways page overflow (providers tab)');
      await shot('Part28_p27_removed_providers');
      await page.click('#ai-rm-tab-models'); const mbtn = page.locator('#ai-removed-models tr[data-removed-model="gpt-4o-mini"] button[data-act="purge-model"]');
      assert.equal(await mbtn.count(), 1); assert.equal(await noSideways(), true); ok(T + 'Part 27: Removed Models row has a Delete button, no overflow');
      await shot('Part28_p27_removed_models');
      const pgo = page.locator('#ai-purge-go'), typed = page.locator('#ai-purge-typed');
      await mbtn.click(); await dlg.waitFor(); await page.waitForTimeout(150);
      assert.equal(await pgo.isDisabled(), true); assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'ai-purge-cancel');
      await shot('Part28_p27_delete_dialog_empty');
      for (const wrong of ['gpt-4o', 'GPT-4O-MINI', 'gpt-4o-min', 'delete']) { await typed.fill(wrong); assert.equal(await pgo.isDisabled(), true, 'disabled for ' + wrong); }
      ok(T + 'Part 27: model Delete stays disabled for partial / wrong-case words');
      await typed.fill(' gpt-4o-mini '); assert.equal(await pgo.isDisabled(), false); ok(T + 'Part 27: exact id (trimmed) enables Delete');
      assert.equal(await inView('#ai-purge-go') && await inView('#ai-purge-cancel'), true); ok(T + 'Part 27: dialog buttons stay in view');
      await shot('Part28_p27_delete_dialog_typed');
      await typed.fill(''); await page.keyboard.press('Escape'); await page.waitForTimeout(100);
      assert.equal(await calls('admin_purge_removed_ai_model'), 0); ok(T + 'Part 27: Esc sends nothing');
      await mbtn.click(); await typed.fill('gpt-4o-mini'); await pgo.click(); await page.waitForTimeout(250);
      assert.equal(await calls('admin_purge_removed_ai_model'), 1); assert.equal(await page.evaluate(() => window.__storageRemove || 0), 0); ok(T + 'Part 27: one model RPC, no Storage removal');
      await page.click('#ai-rm-tab-providers'); await pbtn.click(); await dlg.waitFor();
      await typed.fill('groq'); assert.equal(await pgo.isDisabled(), true); await typed.fill('Groq'); assert.equal(await pgo.isDisabled(), false); ok(T + 'Part 27: provider key is case-sensitive');
      await page.locator('#ai-purge-cancel').click(); await page.waitForTimeout(100); assert.equal(await calls('admin_purge_removed_ai_provider'), 0); ok(T + 'Part 27: Cancel sends nothing');
      await pbtn.click(); await typed.fill('Groq'); await pgo.click(); await page.waitForTimeout(300);
      assert.equal(await calls('admin_purge_removed_ai_provider'), 1); assert.equal(await page.evaluate(() => window.__storageRemove || 0), 1); ok(T + 'Part 27: one provider RPC, package files removed once');
      assert.deepEqual(errors, [], T + 'page errors'); ok(T + 'no page errors');
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(`PASS ${n} checks`);
})().catch((e) => { console.error('FAIL', e && e.stack || e); process.exit(1); });
