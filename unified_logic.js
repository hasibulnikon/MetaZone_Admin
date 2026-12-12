/* MetaZone Admin -- Unified Library: pure logic (no DOM, no Supabase client). Loaded by index.html as window.MZ_UNIFIED and loadable by Node via require().
   It (a) does the BROWSER-SIDE pre-checks of an import file (JSON, format, size; nothing the database already decides), (b) turns the answers of the
   0043 RPCs (admin_unified_*) into plain words and badge descriptors, (c) validates the settings form, (d) plans the library backup files.
   It never classifies a package, never decides whether an import is allowed and never touches the database: the SQL (migrations 0042 / 0043) is the
   authority for every rule. Nothing here is a second copy of the Search Package validator. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.MZ_UNIFIED = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const PACKAGE_FORMAT = 'metazone.search-package';
  const BUNDLE_FORMAT = 'metazone.search-bundle';
  const LIMITS = {
    fileBytes: 50 * 1024 * 1024,          // spec: one bundle / one file
    packageBytes: 4 * 1024 * 1024,        // spec: one package (the Admin may lower it in Settings)
    maxItems: 5000,
    bundlePackages: 2000,                 // spec: packages per bundle
    contributorName: 120,                 // 0039: unified_profiles.name <= 120
    note: 500,                            // 0043: notes are cut at 500
    errorsShown: 50,
    backupPartBytes: 40 * 1024 * 1024,    // one backup file stays well under the 50 MB file limit of the import
    pageSize: 50,
  };
  const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const trim = (s) => String(s == null ? '' : s).trim();
  const utf8Size = (s) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : Buffer.byteLength(s, 'utf8'));

  function fmtBytes(n) {
    n = Number(n); if (!isFinite(n) || n < 0) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + ' MB';
  }
  const shortSha = (s) => (typeof s === 'string' && s.length >= 12 ? s.slice(0, 12) : s || '—');
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));

  // ------------------------------------------------------------------ RPC errors
  const isMissingRpcError = (m) => /could not find the function|PGRST202|function\b[^\n]*\bdoes not exist|in the schema cache|schema cache/i.test(String(m || ''));
  const isForbiddenError = (m) => /forbidden/i.test(String(m || ''));
  function describeRpcError(m) {
    const s = String(m || '');
    if (isMissingRpcError(s)) return { kind: 'missing', text: 'The Unified Library database functions are not installed on this server (migrations 0039-0046 are needed).' };
    if (isForbiddenError(s)) return { kind: 'forbidden', text: 'This account is not an administrator.' };
    return { kind: 'other', text: s || 'The server refused the request.' };
  }

  // ------------------------------------------------------------------ import file: browser-side checks
  // File-level only: name, size. Content problems are found by parseImportText / the server.
  function checkFile(f) {
    const errors = [];
    if (!f) errors.push('Choose a .json file.');
    else {
      if (!/\.json$/i.test(String(f.name || ''))) errors.push('The file must be a .json file.');
      if (!(f.size >= 1)) errors.push('The file is empty.');
      else if (f.size > LIMITS.fileBytes) errors.push('The file is larger than 50 MB (' + fmtBytes(f.size) + ').');
    }
    return { ok: errors.length === 0, errors };
  }

  // Parses the text of a file: ONE Search Package or a Search Bundle (split into packages here, as the SQL accepts only one package per call).
  // Only the envelope is checked (format, version, shape, an obvious size cap). Every package that passes goes to admin_unified_import_preview.
  // opts.packageBytes: the current max_package_bytes (compact JSON.stringify size; the server measures jsonb text, which is never smaller, so this refusal is safe).
  function parseImportText(text, opts) {
    const lim = (opts && Number(opts.packageBytes) > 0) ? Number(opts.packageBytes) : LIMITS.packageBytes;
    const fail = (msg) => ({ ok: false, error: msg });
    let s = String(text == null ? '' : text);
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    if (!s.trim()) return fail('The file is empty.');
    let doc;
    try { doc = JSON.parse(s); } catch (e) { return fail('The file is not valid JSON: ' + (e && e.message ? e.message : 'parse error')); }
    if (!isObj(doc)) return fail('The file must hold one JSON object (a Search Package or a Search Bundle).');
    if (doc.format !== PACKAGE_FORMAT && doc.format !== BUNDLE_FORMAT) return fail('Not a MetaZone search file: "format" must be "' + PACKAGE_FORMAT + '" or "' + BUNDLE_FORMAT + '".');
    if (doc.version !== 1) return fail('Unsupported "version": it must be the number 1.');

    let mode, list;
    if (doc.format === PACKAGE_FORMAT) { mode = 'package'; list = [doc]; }
    else {
      mode = 'bundle';
      if (!Array.isArray(doc.packages)) return fail('A bundle needs a "packages" list.');
      if (doc.packages.length === 0) return fail('The bundle holds no packages.');
      if (doc.packages.length > LIMITS.bundlePackages) return fail('The bundle holds ' + doc.packages.length + ' packages (the limit is ' + LIMITS.bundlePackages + ').');
      list = doc.packages;
    }
    const packages = list.map((p, i) => {
      const e = { index: i + 1, payload: null, label: '', creator_id: '', kind: '', items: 0, bytes: 0, local: 'ready', skip: '' };
      if (!isObj(p)) { e.local = 'skipped'; e.skip = 'This entry is not a JSON object.'; return e; }
      const se = isObj(p.search) ? p.search : {};
      e.kind = typeof se.kind === 'string' ? se.kind : '';
      e.label = typeof se.label === 'string' ? se.label.slice(0, 120) : '';
      e.creator_id = typeof se.creator_id === 'string' ? se.creator_id : '';
      e.items = Array.isArray(p.items) ? p.items.length : 0;
      if (mode === 'bundle' && p.format !== PACKAGE_FORMAT) { e.local = 'skipped'; e.skip = 'Not a Search Package (format).'; return e; }
      if (mode === 'bundle' && e.kind !== 'profile' && e.kind !== 'keyword') { e.local = 'skipped'; e.skip = 'Not a profile or keyword search (' + (e.kind || 'no kind') + ').'; return e; }
      e.bytes = utf8Size(JSON.stringify(p));
      if (e.bytes > lim) { e.local = 'skipped'; e.skip = 'Larger than the package limit (' + fmtBytes(e.bytes) + ' > ' + fmtBytes(lim) + ').'; return e; }
      e.payload = p;
      return e;
    });
    const ready = packages.filter((p) => p.local === 'ready').length;
    return { ok: true, mode, packages, ready, skipped: packages.length - ready, exported_at: typeof doc.exported_at === 'string' ? doc.exported_at : null };
  }

  // ------------------------------------------------------------------ import answers -> words
  const CLASS_TEXT = { new: 'New contributor', replacement: 'Replacement', identical: 'Identical', collision: 'Collision' };
  function classBadge(a) {
    if (!isObj(a) || a.ok !== true) return { text: 'Refused', cls: 'suspended' };
    if (a.can_import === false) {
      if (a.classification === 'keyword') return { text: 'Already tagged', cls: '' };
      if (a.blocked_reason === 'pending_candidate') return { text: 'Blocked: candidate pending', cls: 'premium' };
      if (a.blocked_reason === 'identical') return { text: 'Identical (already stored)', cls: '' };
      if (a.blocked_reason === 'collision') return { text: 'Collision', cls: 'suspended' };
      return { text: CLASS_TEXT[a.classification] || String(a.classification || 'Blocked'), cls: 'suspended' };
    }
    if (a.classification === 'keyword') return { text: 'Keyword tags', cls: 'ok' };
    if (a.classification === 'new') return { text: 'New contributor', cls: 'ok' };
    return { text: CLASS_TEXT[a.classification] || String(a.classification || '—'), cls: 'premium' };
  }
  function blockedText(a) {
    if (!isObj(a) || a.can_import !== false) return '';
    if (a.classification === 'keyword') return 'Every asset in this package already has this keyword. Nothing new to store.';
    if (a.blocked_reason === 'identical') {
      const i = a.identical_to || {};
      return 'The same content is already stored for this contributor (dataset #' + (i.dataset_id == null ? '?' : i.dataset_id) + ', version ' + (i.version == null ? '?' : i.version) + ', ' + (i.status || 'stored') + '). Nothing is stored twice.' +
        (i.can_restore ? ' It is archived: restore it from the contributor page instead of importing it again.' : '');
    }
    if (a.blocked_reason === 'collision') {
      const n = a.collisions && a.collisions.count;
      return plural(Number(n) || 0, 'asset') + ' of this package already belong to ANOTHER contributor\'s active dataset. Nothing can be stored until that is resolved.';
    }
    if (a.blocked_reason === 'pending_candidate') {
      const p = a.pending_candidate || {};
      return 'This contributor already has a candidate waiting for review (dataset #' + (p.dataset_id == null ? '?' : p.dataset_id) + ', version ' + (p.version == null ? '?' : p.version) + '). Approve or reject it in the Review queue first.';
    }
    return 'This package cannot be imported.';
  }
  const WARNING_TEXT = {
    older_than_active: 'This package is OLDER than the active dataset of this contributor (its search date is earlier).',
    other_contributors_excluded: 'The package holds items of other contributors; they are left out (one dataset = one contributor).',
  };
  const warningText = (c) => WARNING_TEXT[c] || String(c);

  const REFUSAL_TEXT = {
    invalid_package: 'The package did not pass the validator. Fix the problems below and export it again.',
    too_large: 'The package is larger than the allowed size.',
    not_profile_package: 'Only profile packages (one contributor) can be imported as datasets.',
    no_items_for_contributor: 'No item in the package belongs to the contributor named in the package.',
    too_many_items: 'The package has more items than the library allows.',
  };
  function refusalText(r) {
    if (!isObj(r)) return 'The server refused the package.';
    let t = REFUSAL_TEXT[r.code] || ('The server refused the package (' + (r.code || 'unknown') + ').');
    if (r.code === 'too_large' && r.size != null && r.limit != null) t += ' ' + fmtBytes(r.size) + ' > ' + fmtBytes(r.limit) + '.';
    if (r.code === 'too_many_items' && r.items != null && r.limit != null) t += ' ' + r.items + ' > ' + r.limit + '.';
    if (r.code === 'not_profile_package' && r.kind) t += ' This package is a "' + r.kind + '" search.';
    return t;
  }
  const validatorErrors = (r) => (isObj(r) && Array.isArray(r.errors) ? r.errors.slice(0, LIMITS.errorsShown).map((e) => ({
    code: String(isObj(e) ? e.code : ''), path: String(isObj(e) ? e.path : ''), message: String(isObj(e) ? e.message : e), fatal: !!(isObj(e) && e.fatal) })) : []);

  // A preview / confirm answer that is a normal return but not an import ("imported": false) or a refusal ("ok": false).
  function importOutcome(r) {
    if (!isObj(r)) return { kind: 'error', text: 'Unexpected answer from the server.' };
    if (r.ok !== true) return { kind: 'refused', text: refusalText(r) };
    if (r.imported === true && r.classification === 'keyword') return { kind: 'imported', text: 'Keyword "' + r.keyword + '" added to ' + plural(Number(r.added) || 0, 'asset id') + '.' };
    if (r.imported === true) {
      const st = r.status === 'active' ? 'is now ACTIVE in the library' : 'is stored as a CANDIDATE and waits for review';
      return { kind: 'imported', text: 'Imported: dataset #' + r.dataset_id + ' (version ' + r.version + ') ' + st + '.' };
    }
    if (r.imported === false) return { kind: 'blocked', text: blockedText(r) || 'Nothing was stored.' };
    return { kind: 'preview', text: '' };
  }

  // ------------------------------------------------------------------ lifecycle answers
  const LIFECYCLE_TEXT = {
    not_found: 'The dataset no longer exists. The list was reloaded.',
    not_a_candidate: 'This dataset is not a candidate any more (someone else changed it). The list was reloaded.',
    not_active: 'This dataset is not active any more. The list was reloaded.',
    not_archived: 'This dataset is not archived any more. The list was reloaded.',
    is_active: 'An active dataset cannot be deleted: archive it first.',
    already_active: 'This dataset is already active.',
    personal_off: 'This user has an active personal OFF (blocked). Remove or change it first; a request never overrides it.',
    already_decided: 'This request was already decided. The list was reloaded.',
    no_profile: 'This contributor has no profile yet (a profile is created when a dataset is first activated), so it cannot be enabled, disabled or renamed.',
    bad_request: 'The request was not valid (contributor id).',
    empty_name: 'The name cannot be empty.',
    name_too_long: 'The name is longer than 120 characters.',
    confirmation_mismatch: 'The typed id does not match the contributor id. Nothing was deleted.',
    has_active_dataset: 'This contributor still has an ACTIVE dataset. Archive it first (Dataset versions, Archive); nothing was deleted.',
    collision: 'Some assets already belong to another contributor\'s active dataset, so nothing was changed.',
    too_many_ids: 'Too many candidates in one request (at most 500). Nothing was approved.',
  };
  const lifecycleText = (r) => (isObj(r) ? (LIFECYCLE_TEXT[r.code] || ('The server refused the change (' + (r.code || 'unknown') + ').')) : 'Unexpected answer from the server.');

  // ------------------------------------------------------------------ Approve all (0044, v1.0.2 Part 6B). The SERVER decides everything (which candidates, order, collisions); these only
  // prepare the call from the rows the screen LISTED and turn the answer into plain words. One failed candidate is still {ok:true, failed:[...]}.
  const APPROVE_ALL_MAX = 500;
  const APPROVE_ALL_MISSING = 'Approve all needs migration 0044 (0044_unified_search_approve_all.sql). Run it in the Supabase SQL Editor (after 0043), then reload. Nothing was approved.';
  const rowName = (r) => trim(r && r.profile_name) || trim(r && r.creator_id) || ('#' + (r && r.id));
  // rows = the candidate rows on screen (admin_unified_list_datasets). The ids sent are exactly these, so a candidate imported a moment later is NOT approved by surprise.
  function approveAllArgs(rows, note) {
    const ids = []; const seen = new Set();
    (Array.isArray(rows) ? rows : []).forEach((r) => { const id = Number(r && r.id); if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) { seen.add(id); ids.push(id); } });
    if (!ids.length) return { ok: false, error: 'There are no candidates to approve.' };
    if (ids.length > APPROVE_ALL_MAX) return { ok: false, error: lifecycleText({ code: 'too_many_ids' }) };
    const n = Array.from(trim(note)).slice(0, LIMITS.note).join('');
    return { ok: true, count: ids.length, args: { p_ids: ids, p_note: n || null } };
  }
  // What the confirmation lists: the first `cap` candidates and how many more there are.
  function approveAllPreview(rows, cap) {
    const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.id != null); const c = cap > 0 ? cap : 20;
    return { count: list.length, more: Math.max(0, list.length - c),
      shown: list.slice(0, c).map((r) => ({ id: r.id, label: rowName(r) + (r.creator_id && trim(r.profile_name) ? ' (' + r.creator_id + ')' : '') + ', version ' + r.version + ', ' + plural(Number(r.item_count) || 0, 'item') })) };
  }
  // The server answer -> { level: ok | warn | error, text, approved, hasMore, failed:[{id, name, creatorId, version, code, reason, count, assets}] }. Only numbers the server returned are shown.
  function approveAllOutcome(r, rows) {
    const byId = new Map((Array.isArray(rows) ? rows : []).filter(isObj).map((x) => [Number(x.id), x]));
    if (!isObj(r)) return { level: 'error', text: 'Unexpected answer from the server.', approved: 0, hasMore: false, failed: [] };
    if (r.ok !== true) return { level: 'error', text: lifecycleText(r), approved: 0, hasMore: false, failed: [] };
    const approved = Number(r.approved) || 0;
    const failed = (Array.isArray(r.failed) ? r.failed : []).filter(isObj).map((f) => { const row = byId.get(Number(f.id)) || {};
      return { id: f.id, name: rowName(Object.assign({ id: f.id }, row)), creatorId: row.creator_id || null, version: row.version == null ? null : row.version, code: String(f.code || 'error'),
               reason: trim(f.reason) || 'The server refused this candidate.', count: f.count == null ? null : Number(f.count), assets: Array.isArray(f.assets) ? f.assets : null }; });
    const hasMore = r.has_more === true;
    let text; let level;
    if (!approved && !failed.length) { text = 'Nothing was approved.'; level = 'warn'; }
    else if (!failed.length) { text = plural(approved, 'candidate') + ' approved.'; level = 'ok'; }
    else { text = approved + ' approved, ' + failed.length + ' failed.'; level = approved ? 'warn' : 'error'; }
    if (hasMore) { text += ' More candidates are waiting; use Approve all again.'; if (level === 'ok') level = 'warn'; }
    return { level, text, approved, hasMore, failed };
  }

  // ------------------------------------------------------------------ contributor administration (0046). The server decides; these only prepare the dialogs.
  // Name: the same shape as the server rule (trim, spaces collapse, 1..120) so the dialog can say so before a request. The server cleans control characters too.
  function checkName(v) {
    const t = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/ {2,}/g, ' ').trim();
    if (!t) return { ok: false, error: 'Enter a name.' };
    if (Array.from(t).length > LIMITS.contributorName) return { ok: false, error: 'The name can have at most ' + LIMITS.contributorName + ' characters.' };
    return { ok: true, name: t };
  }
  // What deleting a contributor would remove, from its dataset rows (admin_unified_list_datasets). Active = the delete is refused (archive first).
  function deletePlan(rows) {
    const r = Array.isArray(rows) ? rows : [];
    const active = r.find((d) => d && d.status === 'active') || null;
    return { versions: r.length, candidates: r.filter((d) => d.status === 'candidate').length, archived: r.filter((d) => d.status === 'archived').length,
      items: r.reduce((n, d) => n + (Number(d.item_count) || 0), 0), active, canDelete: r.length > 0 && !active };
  }
  const contributorBackupFileName = (cid, now, part, total) => 'metazone-contributor-' + String(cid).replace(/[^0-9]/g, '') + '-backup-' + stamp(now || new Date()) + (total > 1 ? '-part' + part + 'of' + total : '') + '.json';

  function statusBadge(status, wasActive) {
    if (status === 'active') return { text: 'Active', cls: 'ok' };
    if (status === 'candidate') return { text: 'Candidate', cls: 'premium' };
    if (status === 'archived') return wasActive === false ? { text: 'Archived (never active)', cls: '' } : { text: 'Archived', cls: '' };
    return { text: String(status || '—'), cls: '' };
  }
  const importStatusBadge = (s) => (s === 'imported' ? { text: 'Imported', cls: 'ok' } : s === 'duplicate' ? { text: 'Duplicate', cls: '' } : s === 'rejected' ? { text: 'Refused', cls: 'suspended' } : { text: String(s || '—'), cls: '' });

  // Actions the UI may offer for a dataset status (the server still decides).
  function datasetActions(d) {
    const s = d && d.status;
    return { approve: s === 'candidate', reject: s === 'candidate', archive: s === 'active', restore: s === 'archived', del: s === 'candidate' || s === 'archived', exp: !!d };
  }

  function pageInfo(total, limit, offset) {
    total = Math.max(0, Number(total) || 0); limit = Math.max(1, Number(limit) || LIMITS.pageSize); offset = Math.max(0, Number(offset) || 0);
    const from = total === 0 ? 0 : offset + 1, to = Math.min(total, offset + limit);
    return { total, from, to, hasPrev: offset > 0, hasNext: offset + limit < total, prevOffset: Math.max(0, offset - limit), nextOffset: offset + limit };
  }

  // ------------------------------------------------------------------ access control (Part 10)
  const ACCESS_REASON = {
    not_signed_in: 'Not signed in', global_off: 'Unified Search is switched OFF for everyone', override_on: 'Personal permission: ON',
    override_off: 'Personal permission: OFF (blocked)', plan_on: 'Allowed by the plan switch', plan_off: 'Not allowed: the plan switch is OFF',
  };
  const accessReasonText = (r) => ACCESS_REASON[r] || String(r || '—');
  const accessBadge = (u) => (u && u.allowed ? { text: 'Allowed', cls: 'ok' } : { text: 'Not allowed', cls: '' });
  // The personal decision of a user row (admin_unified_access_search_users / _list_overrides): null when there is none.
  function overrideInfo(u, fmtDate) {
    if (!isObj(u)) return null; const f = fmtDate || ((x) => String(x));
    const until = u.override_expires_at ? ' until ' + f(u.override_expires_at) : '';
    if (u.override === true) return { text: 'Personal ON' + until, cls: 'ok' };
    if (u.override === false) return { text: 'Personal OFF' + until, cls: 'suspended' };
    if (u.override_expired) return { text: 'Expired' + until, cls: '' };
    return null;
  }
  const requestBadge = (s) => (s === 'pending' ? { text: 'Pending', cls: 'premium' } : s === 'approved' ? { text: 'Approved', cls: 'ok' } : s === 'declined' ? { text: 'Declined', cls: '' } : { text: String(s || '—'), cls: '' });
  // value: the text of a datetime-local input ("" = no expiry). Returns the ISO instant for the RPC; the server checks again.
  function parseExpiry(value, now) {
    const v = trim(value); if (!v) return { ok: true, iso: null };
    const d = new Date(v); if (isNaN(d.getTime())) return { ok: false, error: 'The expiry is not a valid date and time.' };
    if (d.getTime() <= (now instanceof Date ? now.getTime() : Date.now())) return { ok: false, error: 'The expiry must be in the future.' };
    return { ok: true, iso: d.toISOString() };
  }
  // cur = settings as returned; f = { enabled, allow_free, allow_premium } booleans from the form. Only CHANGED values are sent.
  // `opens` lists the plans that become newly available (so the screen can ask before it opens Unified Search to a whole plan).
  function accessSettingsParams(f, cur) {
    const call = {}; const c = cur || {}; const x = f || {};
    if (!!x.enabled !== !!c.enabled) call.p_enabled = !!x.enabled;
    if (!!x.allow_free !== !!c.allow_free) call.p_allow_free = !!x.allow_free;
    if (!!x.allow_premium !== !!c.allow_premium) call.p_allow_premium = !!x.allow_premium;
    const open = (o) => (o.enabled ? [o.allow_free ? 'Free' : null, o.allow_premium ? 'Premium' : null].filter(Boolean) : []);
    const before = open(c), after = open(x);
    return { changed: Object.keys(call).length > 0, call, opens: after.filter((p) => !before.includes(p)) };
  }

  // ------------------------------------------------------------------ settings form
  function parseHosts(text) {
    const seen = []; const bad = [];
    for (const raw of String(text == null ? '' : text).split(/[\s,;]+/)) {
      const h = raw.trim().toLowerCase(); if (!h) continue;
      if (!HOST_RE.test(h)) { bad.push(raw); continue; }
      if (!seen.includes(h)) seen.push(h);
    }
    return { hosts: seen, bad };
  }
  // cur = the settings as the server returned them; f = { max_package_bytes, max_items, url_hosts(text) } (strings from the form).
  // Returns only the CHANGED values as the RPC's named parameters. The server validates again.
  function parseSettingsForm(f, cur) {
    const errors = []; const call = {}; const x = f || {}; const c = cur || {};
    const bytes = trim(x.max_package_bytes), items = trim(x.max_items);
    if (!/^\d+$/.test(bytes)) errors.push('Maximum package size: a whole number of bytes.');
    else if (Number(bytes) < 1024 || Number(bytes) > 4194304) errors.push('Maximum package size must be between 1024 bytes and 4194304 bytes (4 MB).');
    else if (Number(bytes) !== Number(c.max_package_bytes)) call.p_max_package_bytes = Number(bytes);
    if (!/^\d+$/.test(items)) errors.push('Maximum items: a whole number.');
    else if (Number(items) < 1 || Number(items) > 5000) errors.push('Maximum items must be between 1 and 5000.');
    else if (Number(items) !== Number(c.max_items)) call.p_max_items = Number(items);
    const h = parseHosts(x.url_hosts);
    if (h.bad.length) errors.push('Not a valid host name: ' + h.bad.slice(0, 5).join(', ') + (h.bad.length > 5 ? ' ...' : ''));
    else if (h.hosts.length < 1 || h.hosts.length > 50) errors.push('Allowed link hosts: between 1 and 50 host names.');
    else {
      const old = Array.isArray(c.url_hosts) ? c.url_hosts.map((v) => String(v).toLowerCase()).sort().join('|') : null;
      if (h.hosts.slice().sort().join('|') !== old) call.p_url_hosts = h.hosts;
    }
    if (!errors.length && !Object.keys(call).length) errors.push('Nothing changed.');
    return { ok: errors.length === 0, errors, call };
  }

  // ------------------------------------------------------------------ backup / export
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + '-' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds());
  const isoZ = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  // The file name returned by admin_unified_export_dataset, made safe for any file system.
  function safeFileName(name, fallback) {
    let n = String(name == null ? '' : name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 120);
    if (!n) n = fallback || 'metazone-dataset.json';
    if (!/\.json$/i.test(n)) n += '.json';
    return n;
  }
  // items: [{ payload }] -> parts, each at most backupPartBytes (compact size) and bundlePackages packages. Order is kept.
  function planBackupParts(items, opts) {
    const maxBytes = (opts && opts.partBytes) || LIMITS.backupPartBytes, maxPk = (opts && opts.partPackages) || LIMITS.bundlePackages;
    const parts = []; let cur = null;
    for (const it of items) {
      const b = utf8Size(JSON.stringify(it.payload)) + 1;
      if (!cur || cur.bytes + b > maxBytes || cur.packages.length >= maxPk) { cur = { bytes: 0, packages: [] }; parts.push(cur); }
      cur.packages.push(it.payload); cur.bytes += b;
    }
    return parts;
  }
  // The bundle format of the package spec: exactly format, version, exported_at, packages.
  const buildBundleText = (packages, now) => JSON.stringify({ format: BUNDLE_FORMAT, version: 1, exported_at: isoZ(now || new Date()), packages });
  function backupFileName(now, part, total) {
    return 'metazone-library-backup-' + stamp(now || new Date()) + (total > 1 ? '-part' + part + 'of' + total : '') + '.json';
  }

  // Overview bars: [{ key, n, pct }] from assets_by_category (an object).
  function categoryRows(obj) {
    const rows = isObj(obj) ? Object.keys(obj).map((k) => ({ key: k, n: Number(obj[k]) || 0 })) : [];
    const max = rows.reduce((m, r) => Math.max(m, r.n), 0);
    rows.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
    return rows.map((r) => ({ ...r, pct: max ? Math.round((r.n / max) * 100) : 0 }));
  }

  return {
    PACKAGE_FORMAT, BUNDLE_FORMAT, LIMITS,
    fmtBytes, shortSha, plural, utf8Size,
    isMissingRpcError, isForbiddenError, describeRpcError,
    checkFile, parseImportText,
    classBadge, blockedText, warningText, refusalText, validatorErrors, importOutcome,
    lifecycleText, APPROVE_ALL_MAX, APPROVE_ALL_MISSING, approveAllArgs, approveAllPreview, approveAllOutcome, checkName, deletePlan, contributorBackupFileName, statusBadge, importStatusBadge, datasetActions, pageInfo,
    parseHosts, parseSettingsForm, accessReasonText, accessBadge, overrideInfo, requestBadge, parseExpiry, accessSettingsParams,
    safeFileName, planBackupParts, buildBundleText, backupFileName, categoryRows,
  };
});
