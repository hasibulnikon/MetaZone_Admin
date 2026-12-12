// v1.0.2 Part 2: keyword packages in the Unified Library import (logic only; no database, no browser).
const test = require('node:test');
const assert = require('node:assert');
const L = require('../unified_logic.js');
const BUNDLE = 'metazone.search-bundle';
const pk = (kind) => ({ format: 'metazone.search-package', version: 1, search: { kind, label: 'x', query: 'x' }, items: [{}] });

test('a bundle keeps profile and keyword packages, skips file packages', () => {
  const r = L.parseImportText(JSON.stringify({ format: BUNDLE, version: 1, packages: [pk('profile'), pk('keyword'), pk('file')] }));
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.packages.map((p) => p.local), ['ready', 'ready', 'skipped']);
});
test('keyword answers have their own words', () => {
  const a = { ok: true, classification: 'keyword', keyword: 'red flower', added: 2, can_import: true, imported: false };
  assert.equal(L.classBadge(a).text, 'Keyword tags');
  assert.equal(L.importOutcome(Object.assign({}, a, { imported: true })).text, 'Keyword "red flower" added to 2 asset ids.');
  const done = Object.assign({}, a, { added: 0, can_import: false });
  assert.equal(L.classBadge(done).text, 'Already tagged');
  assert.match(L.blockedText(done), /already has this keyword/);
});
