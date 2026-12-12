// Step 4.B - pure logic of the left-navigation controls, plus a STATIC contract check against 0016 (text only: no database).
// It does NOT prove the SQL runs (that needs PostgreSQL: supabase/tests/test_page_registry_nav.py, not run in the authoring environment).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const PAGES = require('../page_logic.js');
const ROOT = process.env.MZ_ADMIN_ROOT || path.join(__dirname, '..');
const sql16 = fs.readFileSync(path.join(ROOT, 'database', '0013_page_registry_and_nav.sql'), 'utf8').replace(/--[^\n]*/g, '');

test('the nav call carries exactly the SQL parameter names', () => {
  assert.deepStrictEqual(PAGES.navVisibleCall('meta', 0), { fn: 'admin_set_page_nav_visible', args: { p_key: 'meta', p_visible: false } });
});
test('parsePlacement: shape, protected pages, malformed rows', () => {
  assert.strictEqual(PAGES.parsePlacement(null), null);
  assert.strictEqual(PAGES.parsePlacement({}), null);
  const p = PAGES.parsePlacement([{ page_key: 'meta', nav_visible: false, core: true }, { page_key: 'dashboard', nav_visible: true }, null, { nav_visible: true }, { page_key: 'zz', nav_visible: true, protected: false }]);
  assert.deepStrictEqual(Object.keys(p).sort(), ['dashboard', 'meta', 'zz']);
  assert.strictEqual(p.meta.nav_visible, false); assert.strictEqual(p.meta.core, true);
  assert.strictEqual(p.dashboard.protected, true); assert.strictEqual(p.zz.protected, false);
});
test('confirmations require the server to echo the requested state', () => {
  assert.ok(PAGES.navConfirmed({ page_key: 'meta', nav_visible: false }, 'meta', false));
  assert.ok(!PAGES.navConfirmed({ page_key: 'meta', nav_visible: true }, 'meta', false));
});
test('contract: 0016 defines the RPCs with the parameter names the Admin sends', () => {
  assert.match(sql16, /function public\.admin_register_page\(p_key text, p_label text\)/);
  assert.match(sql16, /function public\.admin_set_page_nav_visible\(p_key text, p_visible boolean\)/);
  assert.match(sql16, /function public\.admin_list_page_placement\(\)/);
  assert.match(sql16, /function public\.get_my_nav_hidden\(\)/);
});
test('contract: every new function is admin-guarded or user-guarded and revoked from public/anon', () => {
  for (const f of ['admin_register_page', 'admin_set_page_nav_visible', 'admin_list_page_placement']) {
    const body = new RegExp('function public\\.' + f + '[\\s\\S]*?end \\$\\$;').exec(sql16)[0];
    assert.match(body, /_require_admin\(\)/, f);
    assert.match(body, /security definer set search_path = public, pg_temp/, f);
  }
  assert.match(/function public\.get_my_nav_hidden[\s\S]*?end \$\$;/.exec(sql16)[0], /_require_user\(\)/);
  assert.match(sql16, /revoke all on function public\.admin_register_page\(text, text\)\s+from public, anon, authenticated/);
});
