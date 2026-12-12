// v1.0.2 Part 6B: Approve all (logic only; no database, no browser). The server (0044) decides; these helpers prepare the call and word the answer.
const test = require('node:test');
const assert = require('node:assert');
const L = require('../unified_logic.js');
const rows = [{ id: 7, creator_id: '1000001', profile_name: 'Alpha', version: 2, item_count: 50 }, { id: 8, creator_id: '2000002', profile_name: null, version: 3, item_count: 1 },
              { id: 9, creator_id: '3000003', profile_name: 'Gamma', version: 1, item_count: 9 }];

test('args: exactly the listed ids, once each, note trimmed and cut', () => {
  const a = L.approveAllArgs(rows.concat([{ id: 7 }, { id: 'x' }, null, { id: 0 }]), '  hello  ');
  assert.ok(a.ok); assert.deepEqual(a.args, { p_ids: [7, 8, 9], p_note: 'hello' }); assert.equal(a.count, 3);
  assert.equal(L.approveAllArgs(rows, '   ').args.p_note, null);
  assert.equal(L.approveAllArgs(rows, 'x'.repeat(900)).args.p_note.length, L.LIMITS.note);
});
test('args: nothing listed or too many = no call', () => {
  assert.equal(L.approveAllArgs([], '').ok, false); assert.equal(L.approveAllArgs(null, '').ok, false);
  const many = Array.from({ length: 501 }, (_, i) => ({ id: i + 1 }));
  const r = L.approveAllArgs(many, ''); assert.equal(r.ok, false); assert.match(r.error, /at most 500/);
  assert.equal(L.approveAllArgs(many.slice(0, 500), '').ok, true);
});
test('preview: capped list and the rest counted', () => {
  const p = L.approveAllPreview(rows, 2); assert.equal(p.count, 3); assert.equal(p.more, 1); assert.equal(p.shown.length, 2);
  assert.equal(p.shown[0].label, 'Alpha (1000001), version 2, 50 items'); assert.equal(p.shown[1].label, '2000002, version 3, 1 item');
});
test('outcome: all approved', () => {
  const o = L.approveAllOutcome({ ok: true, approved: 3, approved_ids: [7, 8, 9], failed: [], requested: 3, has_more: false }, rows);
  assert.deepEqual([o.level, o.text, o.failed.length], ['ok', '3 candidates approved.', 0]);
  assert.equal(L.approveAllOutcome({ ok: true, approved: 1, failed: [] }, rows).text, '1 candidate approved.');
});
test('outcome: partial with a collision keeps the server reason, names and assets', () => {
  const o = L.approveAllOutcome({ ok: true, approved: 2, approved_ids: [7, 9], requested: 3, has_more: false,
    failed: [{ id: 8, code: 'collision', reason: 'Collision: 1 asset id(s) ...', count: 1, assets: [{ asset_id: '6000001', creator_id: '3000003' }] }] }, rows);
  assert.equal(o.level, 'warn'); assert.equal(o.text, '2 approved, 1 failed.');
  assert.deepEqual([o.failed[0].name, o.failed[0].creatorId, o.failed[0].version, o.failed[0].code, o.failed[0].count], ['2000002', '2000002', 3, 'collision', 1]);
  assert.match(o.failed[0].reason, /^Collision/); assert.equal(o.failed[0].assets[0].asset_id, '6000001');
});
test('outcome: all failed, nothing, more waiting, unknown row, bad answers', () => {
  const all = L.approveAllOutcome({ ok: true, approved: 0, failed: [{ id: 7, code: 'error', reason: 'Error: boom' }, { id: 99, code: 'not_found' }] }, rows);
  assert.deepEqual([all.level, all.text], ['error', '0 approved, 2 failed.']); assert.equal(all.failed[1].name, '#99'); assert.match(all.failed[1].reason, /refused/);
  assert.deepEqual(L.approveAllOutcome({ ok: true, approved: 0, failed: [] }, rows).text, 'Nothing was approved.');
  const more = L.approveAllOutcome({ ok: true, approved: 5, failed: [], has_more: true }, rows);
  assert.equal(more.level, 'warn'); assert.match(more.text, /^5 candidates approved\. More candidates are waiting/); assert.equal(more.hasMore, true);
  const big = L.approveAllOutcome({ ok: false, code: 'too_many_ids', limit: 500 }, rows); assert.equal(big.level, 'error'); assert.match(big.text, /at most 500/);
  assert.equal(L.approveAllOutcome(null, rows).level, 'error'); assert.equal(L.approveAllOutcome({ ok: false, code: 'weird' }, rows).text, 'The server refused the change (weird).');
});
test('missing-migration wording names 0044', () => { assert.match(L.APPROVE_ALL_MISSING, /0044_unified_search_approve_all\.sql/); });
test('contract: the screen calls the function and parameter names that 0044 defines (and grants)', () => {
  const fs = require('node:fs'), path = require('node:path');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'unified_admin.js'), 'utf8');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'database', '0044_unified_search_approve_all.sql'), 'utf8');
  assert.match(ui, /call\('admin_unified_dataset_approve_all', a\.args\)/);
  assert.deepEqual(Object.keys(L.approveAllArgs(rows, 'n').args), ['p_ids', 'p_note']);
  assert.match(sql, /admin_unified_dataset_approve_all\(p_ids bigint\[\] default null, p_note text default null\)/);
  assert.match(sql, /grant execute on function public\.admin_unified_dataset_approve_all\(bigint\[\], text\) to authenticated/);
  assert.match(sql, /perform public\._require_admin\(\);/);
  const app = path.join(__dirname, '..', '..', 'MetaZone_App', 'supabase', 'migrations', '0044_unified_search_approve_all.sql');
  if (fs.existsSync(app)) assert.equal(fs.readFileSync(app, 'utf8'), sql, 'Admin and App copies of 0044 must be identical');
  assert.ok(L.APPROVE_ALL_MAX === 500 && /limit 500|k_limit +constant integer := 500/.test(sql), 'the 500 limit is the same on both sides');
});
