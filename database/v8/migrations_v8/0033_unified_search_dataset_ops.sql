-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0043. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0043 (v1.0.1, Unified Search Part 8): ADMIN DATASET OPERATIONS. Run AFTER 0042 (needs 0039-0040 and 0042).
-- Forward-only, idempotent (create or replace), ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/. Migrations 0039-0042 are untouched.
--
-- WHAT THIS IS. Only functions (no table, no column, no policy change). They implement what the Admin Panel (Parts 9A / 9B) needs to manage contributor datasets
-- on top of the 0042 schema. Users get NOTHING from this file: every admin_* function checks _require_admin() first, no function takes a user id, and nothing is
-- granted except the admin_* functions to `authenticated`. Internal helpers (_unified_*) are revoked from every client role.
--
-- ADMIN RPCs (security definer, fixed search_path, _require_admin() first)
--   admin_unified_import_preview(p_payload)                        READ ONLY dry run: validate, split, classify. Writes nothing (no log row either).
--   admin_unified_import_confirm(p_payload, p_note, p_activate_new) store the dataset (and activate it when the contributor is new), write the import-log row.
--   admin_unified_dataset_approve(p_id, p_note)                    candidate -> active; the previous active dataset is archived first (atomic replacement).
--   admin_unified_dataset_reject(p_id, p_note)                     candidate -> archived (kept as history; activated_at stays NULL = "never active").
--   admin_unified_dataset_archive(p_id, p_note)                    active -> archived; the contributor leaves the library (assets removed, snapshots stay).
--   admin_unified_dataset_restore(p_id, p_note)                    archived -> active; the current active dataset (if any) is archived first (atomic swap).
--   admin_unified_dataset_delete(p_id)                             delete a candidate or archived dataset for good (never an active one).
--   admin_unified_list_contributors(p_search, p_limit, p_offset)   one row per contributor that has datasets or a profile, with active / candidate summary.
--   admin_unified_list_datasets(p_creator_id, p_status, p_limit, p_offset)   dataset versions WITHOUT payload.
--   admin_unified_get_dataset(p_id)                                one dataset (no payload), import-log row, admin e-mails, and for a candidate a review against the active one.
--   admin_unified_import_history(p_creator_id, p_limit, p_offset)  the admin import log (unified_uploads, source admin_import).
--   admin_unified_library_stats()                                  basic library numbers + library_version.
--   admin_unified_export_dataset(p_id)                             the COMPLETE stored JSON package of one dataset.
-- INTERNAL (revoked from clients)
--   _unified_dataset_name, _unified_import_analyze, _unified_refresh_profile, _unified_archive_internal, _unified_activate_internal.
--
-- CLASSIFICATION (import_preview / import_confirm). Looked at the package AFTER the other contributors' items were removed:
--   identical    the same content (payload_sha256, the 0040 recipe) is already stored for this contributor, in any status. Nothing is stored; the answer names the
--                existing dataset (and can_restore when it is archived).
--   collision    some asset_ids already belong to ANOTHER contributor's active dataset. Nothing is stored (the activation would break the asset primary key).
--   replacement  the contributor already has at least one dataset (any status). Stored as a CANDIDATE; the admin reviews and approves it later.
--                BLOCKED (can_import false, blocked_reason 'pending_candidate') while the contributor still has a pending candidate.
--   new          the contributor has no dataset at all. Stored and, because the admin confirmed the import, ACTIVATED at once (p_activate_new false = keep as candidate).
--   Order of the checks: identical, collision, pending candidate, new / replacement.
-- REFUSALS are NORMAL RETURNS ({ok:false, code ...}) so that the import-log row written by import_confirm is kept; unexpected errors RAISE and roll everything back.
--   codes: invalid_package (+errors, error_count), too_large, not_profile_package, no_items_for_contributor, too_many_items. Blocked / identical / collision come back
--   as {ok:true, can_import:false, classification ...} from the preview and {ok:true, imported:false ...} from the confirm.
-- RULES
--   * Only kind 'profile' packages are accepted. The contributor is search.creator_id. Items of other contributors are EXCLUDED before storing (counted and listed per
--     contributor in `excluded`); search.count and the stored payload are rebuilt from the kept items, in their original order. The validator is untouched.
--   * Limits: the raw package <= settings.max_package_bytes, the kept items <= settings.max_items, the stored (kept) package <= max_package_bytes (and the hard 4 MB / 5000).
--   * ONE advisory lock 'mz_unified_datasets' (taken by every writing RPC, first thing after the admin check) serialises all lifecycle changes. Replacement = archive the
--     old active dataset (assets deleted), then activate the new one, in the SAME function call: a failure anywhere rolls the whole call back.
--   * Activation: profile row first (created when missing, `enabled` / `note` / `first_seen` never touched), then status active, then assets, then snapshots, then profile
--     statistics. Assets use the stored payload, category = _unified_category(content_type), snapshot_at = the dataset's searched_at.
--   * PROFILE NAME. candidate = search.profile_name, else the most frequent non-empty creator_name of the contributor's items (ties: alphabetical). An empty candidate never
--     replaces a stored name; a non-empty one fills an empty name; otherwise it replaces the stored name only when the dataset's searched_at is >= the searched_at of every
--     OTHER dataset of that contributor (so restoring an old version cannot bring back an outdated name).
--   * PROFILE STATISTICS: asset_count = real count of the contributor's assets; has_full_scan = the contributor has an active dataset; last_update = now() on every change.
--     unified_profiles.upload_count is a legacy column and is NOT maintained any more (stays as it is).
--   * SNAPSHOTS (download history): written at activation, taken_at = the dataset's searched_at, only when downloads differ from the newest earlier snapshot of that asset,
--     at most one per asset per UTC day (ON CONFLICT on the 0039 index expression). Archiving never deletes snapshots.
--   * library_version: bumped by the 0042 dataset trigger on every change of the active set. Nothing else is needed here.
--   * Every writing RPC writes one control_audit row (_audit): unified_dataset_import / _approve / _reject / _archive / _restore / _delete. An import that is refused
--     (rejected / duplicate) is recorded in unified_uploads only.
--
-- NOT VERIFIED (nothing was run; all for T2): that this file parses; the DO block; jsonb_to_recordset with text[] and date columns; ON CONFLICT on the expression index;
-- `select ... into` of composite rows; the guard trigger of 0042 when status changes inside these functions; row_number() inside the collision lists;
-- performance with 5000 items; the whole replace / restore / reject / delete flow including the lock and the rollback on failure.

begin;

do $$ begin
  if to_regprocedure('public._require_admin()') is null
     or to_regprocedure('public._audit(text, text, jsonb)') is null
     or to_regprocedure('public._unified_validate_package(jsonb)') is null
     or to_regprocedure('public._unified_compact_size(jsonb)') is null
     or to_regprocedure('public._unified_settings()') is null
     or to_regprocedure('public._unified_category(text)') is null
     or to_regprocedure('public._unified_bump_library_version()') is null
     or to_regclass('public.unified_datasets') is null
     or to_regclass('public.unified_library_state') is null
     or to_regclass('public.unified_uploads') is null
     or to_regclass('public.unified_profiles') is null
     or to_regclass('public.unified_assets') is null
     or to_regclass('public.unified_asset_snapshots') is null then
    raise exception '0043 needs 0001, 0013 and 0039-0042 (Unified Search datasets): run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== A. internal helpers
-- Profile name candidate for one contributor: search.profile_name, else the most frequent non-empty creator_name among that contributor's items.
create or replace function public._unified_dataset_name(p_payload jsonb, p_creator_id text) returns text
language sql stable set search_path = public, pg_temp as $$
  select coalesce(
    nullif(btrim(p_payload #>> '{search,profile_name}'), ''),
    (select x.nm
       from (select nullif(btrim(e.value ->> 'creator_name'), '') as nm, count(*) as cnt
               from jsonb_array_elements(p_payload -> 'items') e
              where e.value ->> 'creator_id' = p_creator_id
              group by nullif(btrim(e.value ->> 'creator_name'), '')) x
      where x.nm is not null
      order by x.cnt desc, x.nm
      limit 1),
    '')
$$;

-- Recomputes the statistics of one contributor profile from the real tables. No row = nothing to do.
create or replace function public._unified_refresh_profile(p_creator_id text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.unified_profiles p set
    asset_count   = (select count(*)::integer from public.unified_assets a where a.creator_id = p.creator_id),
    has_full_scan = exists (select 1 from public.unified_datasets d where d.creator_id = p.creator_id and d.status = 'active'),
    last_update   = now()
  where p.creator_id = p_creator_id
$$;

-- Read-only analysis shared by preview and confirm. Returns a jsonb with ok / code, or ok:true plus the classification and `clean` (the package that would be stored:
-- validated, other contributors' items removed, search.count rebuilt). The public preview strips `clean` (it can be 4 MB).
create or replace function public._unified_import_analyze(p_payload jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  s            public.unified_settings;
  v_lim_bytes  integer;
  v_lim_items  integer;
  v_raw_bytes  integer;
  v_res        jsonb;
  v_clean      jsonb;
  v_cid        text;
  v_items      jsonb;
  v_kept       jsonb;
  v_src_n      integer;
  v_n          integer;
  v_bytes      integer;
  v_sha        text;
  v_excl       jsonb;
  v_excl_n     integer;
  v_dup        public.unified_datasets;
  v_pend       public.unified_datasets;
  v_act        public.unified_datasets;
  v_has_any    boolean;
  v_coll_n     integer;
  v_coll       jsonb;
  v_class      text;
  v_can        boolean := true;
  v_block      text;
  v_warn       jsonb := '[]'::jsonb;
  v_at         timestamptz;
  v_repl       jsonb := null;
begin
  select * into s from public._unified_settings();
  v_lim_bytes := coalesce(s.max_package_bytes, 4194304);
  v_lim_items := coalesce(s.max_items, 5000);

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_package', 'error_count', 1,
      'errors', jsonb_build_array(jsonb_build_object('code', 'not_object', 'path', '', 'fatal', true, 'message', 'a package must be a JSON object')));
  end if;

  v_raw_bytes := public._unified_compact_size(p_payload);
  if v_raw_bytes > v_lim_bytes then
    return jsonb_build_object('ok', false, 'code', 'too_large', 'size', v_raw_bytes, 'limit', v_lim_bytes);
  end if;

  v_res := public._unified_validate_package(p_payload);                               -- the strict validator of 0040, unchanged
  if (v_res ->> 'ok')::boolean is not true then
    return jsonb_build_object('ok', false, 'code', 'invalid_package', 'errors', v_res -> 'errors', 'error_count', v_res -> 'error_count');
  end if;
  v_clean := v_res -> 'clean';

  if (v_clean #>> '{search,kind}') is distinct from 'profile' then
    return jsonb_build_object('ok', false, 'code', 'not_profile_package', 'kind', v_clean #>> '{search,kind}');
  end if;
  v_cid   := v_clean #>> '{search,creator_id}';                                         -- the validator guarantees it for kind profile
  v_items := v_clean -> 'items';
  v_src_n := jsonb_array_length(v_items);
  v_at    := to_timestamp((v_clean #>> '{search,searched_at}')::double precision);

  -- one dataset = one contributor: keep this contributor's items (original order), report the others
  select coalesce(jsonb_agg(e.value order by e.ordinality) filter (where e.value ->> 'creator_id' = v_cid), '[]'::jsonb),
         count(*) filter (where e.value ->> 'creator_id' = v_cid)
    into v_kept, v_n
    from jsonb_array_elements(v_items) with ordinality as e;

  select coalesce(jsonb_agg(jsonb_build_object('creator_id', g.cid, 'items', g.n) order by g.cid), '[]'::jsonb), coalesce(sum(g.n), 0)::integer
    into v_excl, v_excl_n
    from (select e.value ->> 'creator_id' as cid, count(*)::integer as n
            from jsonb_array_elements(v_items) e
           where e.value ->> 'creator_id' <> v_cid
           group by e.value ->> 'creator_id') g;

  if v_n = 0 then
    return jsonb_build_object('ok', false, 'code', 'no_items_for_contributor', 'creator_id', v_cid,
      'excluded', jsonb_build_object('items', v_excl_n, 'contributors', v_excl));
  end if;
  if v_n > v_lim_items then
    return jsonb_build_object('ok', false, 'code', 'too_many_items', 'items', v_n, 'limit', v_lim_items, 'creator_id', v_cid);
  end if;

  v_clean := jsonb_set(jsonb_set(v_clean, '{items}', v_kept), '{search,count}', to_jsonb(v_n));
  v_bytes := public._unified_compact_size(v_clean);
  if v_bytes > v_lim_bytes then
    return jsonb_build_object('ok', false, 'code', 'too_large', 'size', v_bytes, 'limit', v_lim_bytes, 'creator_id', v_cid);
  end if;
  v_sha := encode(sha256(convert_to(((v_clean - 'exported_at') - 'app_version')::text, 'UTF8')), 'hex');     -- same recipe as 0040 / the 0042 trigger

  select * into v_dup from public.unified_datasets d where d.creator_id = v_cid and d.payload_sha256 = v_sha;
  select * into v_pend from public.unified_datasets d where d.creator_id = v_cid and d.status = 'candidate';
  select * into v_act  from public.unified_datasets d where d.creator_id = v_cid and d.status = 'active';
  v_has_any := exists (select 1 from public.unified_datasets d where d.creator_id = v_cid);

  select count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object('asset_id', c.asset_id, 'creator_id', c.creator_id) order by c.asset_id) filter (where c.rn <= 50), '[]'::jsonb)
    into v_coll_n, v_coll
    from (select a.asset_id, a.creator_id, row_number() over (order by a.asset_id) as rn
            from jsonb_to_recordset(v_kept) as x(asset_id text)
            join public.unified_assets a on a.asset_id = x.asset_id
           where a.creator_id <> v_cid) c;

  if v_dup.id is not null then
    v_class := 'identical'; v_can := false; v_block := 'identical';
  elsif v_coll_n > 0 then
    v_class := 'collision'; v_can := false; v_block := 'collision';
  elsif v_pend.id is not null then
    v_class := 'replacement'; v_can := false; v_block := 'pending_candidate';
  elsif v_has_any then
    v_class := 'replacement';
  else
    v_class := 'new';
  end if;

  if v_act.id is not null then
    if v_at < v_act.searched_at then v_warn := v_warn || to_jsonb('older_than_active'::text); end if;
    select jsonb_build_object(
             'active_items', v_act.item_count, 'new_items', v_n,
             'added',   count(*) filter (where o.asset_id is null),
             'removed', (select count(*) from jsonb_to_recordset(v_act.payload -> 'items') as q(asset_id text)
                          where not exists (select 1 from jsonb_to_recordset(v_kept) as k(asset_id text) where k.asset_id = q.asset_id)),
             'kept',    count(*) filter (where o.asset_id is not null))
      into v_repl
      from jsonb_to_recordset(v_kept) as n(asset_id text)
      left join jsonb_to_recordset(v_act.payload -> 'items') as o(asset_id text) on o.asset_id = n.asset_id;
  end if;
  if v_excl_n > 0 then v_warn := v_warn || to_jsonb('other_contributors_excluded'::text); end if;

  return jsonb_build_object(
    'ok', true, 'classification', v_class, 'can_import', v_can, 'blocked_reason', v_block,
    'creator_id', v_cid, 'profile_name', public._unified_dataset_name(v_clean, v_cid),
    'label', v_clean #>> '{search,label}', 'searched_at', v_at,
    'source_item_count', v_src_n, 'item_count', v_n, 'payload_bytes', v_bytes, 'payload_sha256', v_sha,
    'excluded', jsonb_build_object('items', v_excl_n, 'contributors', v_excl),
    'collisions', jsonb_build_object('count', v_coll_n, 'assets', v_coll),
    'identical_to', case when v_dup.id is null then null
                         else jsonb_build_object('dataset_id', v_dup.id, 'version', v_dup.version, 'status', v_dup.status, 'can_restore', v_dup.status = 'archived') end,
    'pending_candidate', case when v_pend.id is null then null
                              else jsonb_build_object('dataset_id', v_pend.id, 'version', v_pend.version, 'item_count', v_pend.item_count, 'created_at', v_pend.created_at) end,
    'active_dataset', case when v_act.id is null then null
                           else jsonb_build_object('dataset_id', v_act.id, 'version', v_act.version, 'item_count', v_act.item_count, 'searched_at', v_act.searched_at) end,
    'replacement', v_repl,
    'new_status', case when v_class = 'new' then 'active' else 'candidate' end,
    'warnings', v_warn,
    'clean', v_clean);
end $$;

-- Archives one dataset (candidate or active; archived = nothing to do) and removes its assets. CALLER holds the lock. Returns the number of assets removed.
create or replace function public._unified_archive_internal(p_id bigint) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets; v_n integer := 0;
begin
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then raise exception 'dataset % not found', p_id using errcode = 'P0002'; end if;
  if d.status = 'archived' then return 0; end if;
  update public.unified_datasets set status = 'archived' where id = p_id;              -- the 0042 trigger writes archived_at / archived_by and bumps library_version
  delete from public.unified_assets where dataset_id = p_id;                             -- snapshots stay (no FK any more)
  get diagnostics v_n = row_count;
  perform public._unified_refresh_profile(d.creator_id);
  return v_n;
end $$;

-- Activates a candidate or archived dataset. CALLER holds the lock. Expected refusals RETURN {ok:false, code}; other errors raise (the caller's statement rolls back).
--   not_found / already_active / collision (assets that belong to ANOTHER contributor's active dataset). Nothing is changed when ok is false.
create or replace function public._unified_activate_internal(p_id bigint) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d         public.unified_datasets;
  v_old     bigint;
  v_old_n   integer := 0;
  v_name    text;
  v_coll_n  integer;
  v_coll    jsonb;
  v_assets  integer;
  v_snaps   integer;
begin
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if d.status = 'active' then return jsonb_build_object('ok', false, 'code', 'already_active', 'dataset_id', p_id); end if;

  select count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object('asset_id', c.asset_id, 'creator_id', c.creator_id) order by c.asset_id) filter (where c.rn <= 50), '[]'::jsonb)
    into v_coll_n, v_coll
    from (select a.asset_id, a.creator_id, row_number() over (order by a.asset_id) as rn
            from jsonb_to_recordset(d.payload -> 'items') as x(asset_id text)
            join public.unified_assets a on a.asset_id = x.asset_id
           where a.creator_id <> d.creator_id) c;
  if v_coll_n > 0 then
    return jsonb_build_object('ok', false, 'code', 'collision', 'dataset_id', p_id, 'count', v_coll_n, 'assets', v_coll);
  end if;

  -- 1. the previous active dataset of this contributor goes first (assets removed, status archived)
  select x.id into v_old from public.unified_datasets x where x.creator_id = d.creator_id and x.status = 'active' for update;
  if v_old is not null then v_old_n := public._unified_archive_internal(v_old); end if;

  -- 2. profile (created when missing). enabled / note / first_seen are never touched.
  v_name := public._unified_dataset_name(d.payload, d.creator_id);
  insert into public.unified_profiles as p (creator_id, name, has_full_scan, first_seen, last_update)
  values (d.creator_id, v_name, true, now(), now())
  on conflict (creator_id) do update set
    name = case
             when excluded.name = '' then p.name
             when p.name = '' then excluded.name
             when d.searched_at >= coalesce((select max(o.searched_at) from public.unified_datasets o where o.creator_id = d.creator_id and o.id <> d.id), '-infinity'::timestamptz)
               then excluded.name
             else p.name
           end,
    has_full_scan = true,
    last_update   = now();

  -- 3. the dataset becomes active (trigger: timestamps, admin id, library_version)
  update public.unified_datasets set status = 'active' where id = p_id;

  -- 4. assets (the 0042 guard needs the dataset to be active already; the old assets of this contributor are gone, collisions were excluded above)
  insert into public.unified_assets
    (asset_id, creator_id, title, category, content_type, downloads, created_at, ai, thumb_url, details_url, keywords, snapshot_at, dataset_id)
  select x.asset_id, x.creator_id, coalesce(x.title, ''),
         public._unified_category(coalesce(x.content_type, '')),                         -- never a submitted category
         coalesce(x.content_type, ''), coalesce(x.downloads, 0), x.created_at, coalesce(x.ai, false),
         x.thumb_url, x.details_url, coalesce(x.keywords, '{}'::text[]), d.searched_at, p_id
    from jsonb_to_recordset(d.payload -> 'items') as x(asset_id text, creator_id text, title text, content_type text, downloads bigint,
                                                       created_at date, ai boolean, thumb_url text, details_url text, keywords text[])
   order by x.asset_id;
  get diagnostics v_assets = row_count;

  -- 5. download history: only when downloads differ from the newest earlier snapshot of the asset; one per asset per UTC day
  insert into public.unified_asset_snapshots (asset_id, taken_at, downloads)
  select x.asset_id, d.searched_at, coalesce(x.downloads, 0)
    from jsonb_to_recordset(d.payload -> 'items') as x(asset_id text, downloads bigint)
   where coalesce(x.downloads, 0) is distinct from
         (select s.downloads from public.unified_asset_snapshots s
           where s.asset_id = x.asset_id and s.taken_at <= d.searched_at
           order by s.taken_at desc limit 1)
  on conflict (asset_id, ((taken_at at time zone 'UTC')::date)) do nothing;
  get diagnostics v_snaps = row_count;

  -- 6. statistics
  perform public._unified_refresh_profile(d.creator_id);

  return jsonb_build_object('ok', true, 'dataset_id', p_id, 'creator_id', d.creator_id, 'version', d.version,
    'archived_dataset_id', v_old, 'archived_assets_removed', v_old_n, 'assets', v_assets, 'snapshots', v_snaps);
end $$;

-- ====================================================================== B. import
create or replace function public.admin_unified_import_preview(p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  return public._unified_import_analyze(p_payload) - 'clean';
end $$;

create or replace function public.admin_unified_import_confirm(
  p_payload      jsonb,
  p_note         text    default '',
  p_activate_new boolean default true) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a        jsonb;
  v_note   text := left(btrim(coalesce(p_note, '')), 500);
  v_log    bigint;
  v_status text;
  v_reason text;
  v_ds     public.unified_datasets;
  v_act    jsonb;
  v_out    jsonb;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  a := public._unified_import_analyze(p_payload);

  -- refused: nothing stored, one log row, normal return
  if (a ->> 'ok')::boolean is not true then
    v_reason := left((a ->> 'code') || coalesce(': ' || (a #>> '{errors,0,message}'), ''), 500);
    insert into public.unified_uploads (user_id, source, kind, creator_id, item_count, status, reject_reason)
    values (auth.uid(), 'admin_import', 'profile', a ->> 'creator_id', 0, 'rejected', v_reason);
    return (a - 'clean') || jsonb_build_object('imported', false);
  end if;
  if (a ->> 'can_import')::boolean is not true then
    v_status := case when a ->> 'classification' = 'identical' then 'duplicate' else 'rejected' end;
    insert into public.unified_uploads (user_id, source, kind, label, creator_id, searched_at, item_count, payload_sha256, status, reject_reason)
    values (auth.uid(), 'admin_import', 'profile', left(a ->> 'label', 120), a ->> 'creator_id', (a ->> 'searched_at')::timestamptz,
            (a ->> 'item_count')::integer, a ->> 'payload_sha256', v_status, left(a ->> 'blocked_reason', 500));
    return (a - 'clean') || jsonb_build_object('imported', false);
  end if;

  -- accepted: log row, candidate dataset (the 0042 trigger derives version / counts / sha), activation for a new contributor
  insert into public.unified_uploads (user_id, source, kind, label, creator_id, searched_at, item_count, payload_sha256, status, flags, app_version)
  values (auth.uid(), 'admin_import', 'profile', left(a ->> 'label', 120), a ->> 'creator_id', (a ->> 'searched_at')::timestamptz,
          (a ->> 'item_count')::integer, a ->> 'payload_sha256', 'imported',
          case when (a #>> '{excluded,items}')::integer > 0 then array['other_contributors_excluded'] else '{}'::text[] end,
          left(a #>> '{clean,app_version}', 32))
  returning id into v_log;

  insert into public.unified_datasets (creator_id, payload, import_id, note)
  values (a ->> 'creator_id', a -> 'clean', v_log, v_note)
  returning * into v_ds;

  if a ->> 'classification' = 'new' and coalesce(p_activate_new, true) then
    v_act := public._unified_activate_internal(v_ds.id);
    if (v_act ->> 'ok')::boolean is not true then
      raise exception 'activation of the new dataset failed: %', v_act ->> 'code';       -- rolls back the log row and the dataset as well
    end if;
  end if;

  select * into v_ds from public.unified_datasets x where x.id = v_ds.id;
  perform public._audit('unified_dataset_import', 'unified_dataset:' || v_ds.id,
    jsonb_build_object('creator_id', v_ds.creator_id, 'version', v_ds.version, 'status', v_ds.status, 'classification', a ->> 'classification',
                       'items', v_ds.item_count, 'excluded_items', (a #>> '{excluded,items}')::integer, 'import_id', v_log));
  v_out := (a - 'clean') || jsonb_build_object('imported', true, 'dataset_id', v_ds.id, 'version', v_ds.version, 'status', v_ds.status,
                                                 'import_id', v_log, 'library_version', public._unified_library_version());
  return v_out;
end $$;

-- ====================================================================== C. lifecycle
create or replace function public.admin_unified_dataset_approve(p_id bigint, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets; v_act jsonb;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if d.status <> 'candidate' then return jsonb_build_object('ok', false, 'code', 'not_a_candidate', 'status', d.status); end if;
  v_act := public._unified_activate_internal(p_id);
  if (v_act ->> 'ok')::boolean is not true then return v_act; end if;                  -- collision: nothing was changed
  if p_note is not null then update public.unified_datasets set note = left(btrim(p_note), 500) where id = p_id; end if;
  perform public._audit('unified_dataset_approve', 'unified_dataset:' || p_id,
    jsonb_build_object('creator_id', d.creator_id, 'version', d.version, 'archived_dataset_id', v_act -> 'archived_dataset_id', 'assets', v_act -> 'assets'));
  return v_act || jsonb_build_object('library_version', public._unified_library_version());
end $$;

create or replace function public.admin_unified_dataset_reject(p_id bigint, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if d.status <> 'candidate' then return jsonb_build_object('ok', false, 'code', 'not_a_candidate', 'status', d.status); end if;
  perform public._unified_archive_internal(p_id);                                       -- kept as history; activated_at stays NULL
  if p_note is not null then update public.unified_datasets set note = left(btrim(p_note), 500) where id = p_id; end if;
  perform public._audit('unified_dataset_reject', 'unified_dataset:' || p_id, jsonb_build_object('creator_id', d.creator_id, 'version', d.version));
  return jsonb_build_object('ok', true, 'dataset_id', p_id, 'status', 'archived');
end $$;

create or replace function public.admin_unified_dataset_archive(p_id bigint, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets; v_n integer;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if d.status <> 'active' then return jsonb_build_object('ok', false, 'code', 'not_active', 'status', d.status); end if;
  v_n := public._unified_archive_internal(p_id);
  if p_note is not null then update public.unified_datasets set note = left(btrim(p_note), 500) where id = p_id; end if;
  perform public._audit('unified_dataset_archive', 'unified_dataset:' || p_id,
    jsonb_build_object('creator_id', d.creator_id, 'version', d.version, 'assets_removed', v_n));
  return jsonb_build_object('ok', true, 'dataset_id', p_id, 'status', 'archived', 'assets_removed', v_n, 'library_version', public._unified_library_version());
end $$;

create or replace function public.admin_unified_dataset_restore(p_id bigint, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets; v_act jsonb;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if d.status <> 'archived' then return jsonb_build_object('ok', false, 'code', 'not_archived', 'status', d.status); end if;
  v_act := public._unified_activate_internal(p_id);
  if (v_act ->> 'ok')::boolean is not true then return v_act; end if;
  if p_note is not null then update public.unified_datasets set note = left(btrim(p_note), 500) where id = p_id; end if;
  perform public._audit('unified_dataset_restore', 'unified_dataset:' || p_id,
    jsonb_build_object('creator_id', d.creator_id, 'version', d.version, 'archived_dataset_id', v_act -> 'archived_dataset_id', 'assets', v_act -> 'assets'));
  return v_act || jsonb_build_object('library_version', public._unified_library_version());
end $$;

create or replace function public.admin_unified_dataset_delete(p_id bigint) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  select * into d from public.unified_datasets x where x.id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if d.status = 'active' then return jsonb_build_object('ok', false, 'code', 'is_active'); end if;
  delete from public.unified_datasets where id = p_id;                                  -- the import-log row stays; snapshots stay
  perform public._audit('unified_dataset_delete', 'unified_dataset:' || p_id,
    jsonb_build_object('creator_id', d.creator_id, 'version', d.version, 'status', d.status, 'items', d.item_count, 'payload_sha256', d.payload_sha256));
  return jsonb_build_object('ok', true, 'dataset_id', p_id, 'deleted_status', d.status);
end $$;

-- ====================================================================== D. read RPCs (admin only, nothing is written)
create or replace function public.admin_unified_list_contributors(
  p_search text default null, p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_lim integer := least(greatest(coalesce(p_limit, 50), 1), 200); v_off integer := greatest(coalesce(p_offset, 0), 0);
        v_q text := nullif(btrim(coalesce(p_search, '')), ''); v_total integer; v_rows jsonb;
begin
  perform public._require_admin();
  if v_q is not null then v_q := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_'); end if;

  with ids as (
    select d.creator_id from public.unified_datasets d
    union
    select p.creator_id from public.unified_profiles p),
  c as (
    select i.creator_id, p.name, p.enabled, p.asset_count, p.last_update
      from ids i left join public.unified_profiles p on p.creator_id = i.creator_id
     where v_q is null or i.creator_id like v_q || '%' escape '\' or coalesce(p.name, '') ilike '%' || v_q || '%' escape '\')
  select count(*)::integer into v_total from c;

  with ids as (
    select d.creator_id from public.unified_datasets d
    union
    select p.creator_id from public.unified_profiles p),
  c as (
    select i.creator_id, p.name, p.enabled, p.asset_count, p.last_update
      from ids i left join public.unified_profiles p on p.creator_id = i.creator_id
     where v_q is null or i.creator_id like v_q || '%' escape '\' or coalesce(p.name, '') ilike '%' || v_q || '%' escape '\'),
  pg as (select * from c order by coalesce(name, '') = '', lower(coalesce(name, '')), creator_id limit v_lim offset v_off)
  select coalesce(jsonb_agg(jsonb_build_object(
           'creator_id', pg.creator_id, 'name', coalesce(pg.name, ''), 'enabled', pg.enabled, 'asset_count', coalesce(pg.asset_count, 0), 'last_update', pg.last_update,
           'dataset_count', (select count(*) from public.unified_datasets d where d.creator_id = pg.creator_id),
           'archived_count', (select count(*) from public.unified_datasets d where d.creator_id = pg.creator_id and d.status = 'archived'),
           'active', (select jsonb_build_object('dataset_id', d.id, 'version', d.version, 'item_count', d.item_count, 'searched_at', d.searched_at, 'activated_at', d.activated_at)
                        from public.unified_datasets d where d.creator_id = pg.creator_id and d.status = 'active'),
           'candidate', (select jsonb_build_object('dataset_id', d.id, 'version', d.version, 'item_count', d.item_count, 'searched_at', d.searched_at, 'created_at', d.created_at)
                           from public.unified_datasets d where d.creator_id = pg.creator_id and d.status = 'candidate'))
         order by coalesce(pg.name, '') = '', lower(coalesce(pg.name, '')), pg.creator_id), '[]'::jsonb)
    into v_rows from pg;

  return jsonb_build_object('total', v_total, 'limit', v_lim, 'offset', v_off, 'rows', v_rows);
end $$;

create or replace function public.admin_unified_list_datasets(
  p_creator_id text default null, p_status text default null, p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_lim integer := least(greatest(coalesce(p_limit, 50), 1), 200); v_off integer := greatest(coalesce(p_offset, 0), 0); v_total integer; v_rows jsonb;
begin
  perform public._require_admin();
  if p_status is not null and p_status not in ('candidate', 'active', 'archived') then
    raise exception 'status must be candidate, active or archived' using errcode = '22023'; end if;

  select count(*)::integer into v_total from public.unified_datasets d
   where (p_creator_id is null or d.creator_id = p_creator_id) and (p_status is null or d.status = p_status);

  select coalesce(jsonb_agg((to_jsonb(x) - 'payload' - 'pname') || jsonb_build_object('was_active', x.activated_at is not null, 'profile_name', x.pname)
                            order by x.created_at desc, x.id desc), '[]'::jsonb)
    into v_rows
    from (select d.*, (select p.name from public.unified_profiles p where p.creator_id = d.creator_id) as pname
            from public.unified_datasets d
           where (p_creator_id is null or d.creator_id = p_creator_id) and (p_status is null or d.status = p_status)
           order by d.created_at desc, d.id desc limit v_lim offset v_off) x;

  return jsonb_build_object('total', v_total, 'limit', v_lim, 'offset', v_off, 'rows', v_rows);
end $$;

create or replace function public.admin_unified_get_dataset(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets; v_act public.unified_datasets; v_log jsonb; v_review jsonb := null; v_pname text;
begin
  perform public._require_admin();
  select * into d from public.unified_datasets x where x.id = p_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  select p.name into v_pname from public.unified_profiles p where p.creator_id = d.creator_id;

  select to_jsonb(u) - 'payload' - 'user_id' || jsonb_build_object('admin_email', (select p.email from public.profiles p where p.id = u.user_id))
    into v_log from public.unified_uploads u where u.id = d.import_id;

  if d.status = 'candidate' then
    select * into v_act from public.unified_datasets x where x.creator_id = d.creator_id and x.status = 'active';
    if v_act.id is not null then
      select jsonb_build_object(
               'active_dataset_id', v_act.id, 'active_version', v_act.version, 'active_items', v_act.item_count, 'active_searched_at', v_act.searched_at,
               'candidate_items', d.item_count, 'candidate_searched_at', d.searched_at, 'older_than_active', d.searched_at < v_act.searched_at,
               'added_count',   (select count(*) from jsonb_to_recordset(d.payload -> 'items') n(asset_id text)
                                  where not exists (select 1 from jsonb_to_recordset(v_act.payload -> 'items') o(asset_id text) where o.asset_id = n.asset_id)),
               'removed_count', (select count(*) from jsonb_to_recordset(v_act.payload -> 'items') o(asset_id text)
                                  where not exists (select 1 from jsonb_to_recordset(d.payload -> 'items') n(asset_id text) where n.asset_id = o.asset_id)),
               'added_sample',  (select coalesce(jsonb_agg(jsonb_build_object('asset_id', s.asset_id, 'title', s.title)), '[]'::jsonb)
                                   from (select n.asset_id, n.title from jsonb_to_recordset(d.payload -> 'items') n(asset_id text, title text)
                                          where not exists (select 1 from jsonb_to_recordset(v_act.payload -> 'items') o(asset_id text) where o.asset_id = n.asset_id)
                                          order by n.asset_id limit 20) s),
               'removed_sample',(select coalesce(jsonb_agg(jsonb_build_object('asset_id', s.asset_id, 'title', s.title)), '[]'::jsonb)
                                   from (select o.asset_id, o.title from jsonb_to_recordset(v_act.payload -> 'items') o(asset_id text, title text)
                                          where not exists (select 1 from jsonb_to_recordset(d.payload -> 'items') n(asset_id text) where n.asset_id = o.asset_id)
                                          order by o.asset_id limit 20) s))
        into v_review;
    end if;
  end if;

  return jsonb_build_object('ok', true,
    'dataset', (to_jsonb(d) - 'payload') || jsonb_build_object('was_active', d.activated_at is not null, 'profile_name', v_pname,
        'created_by_email',   (select p.email from public.profiles p where p.id = d.created_by),
        'activated_by_email', (select p.email from public.profiles p where p.id = d.activated_by),
        'archived_by_email',  (select p.email from public.profiles p where p.id = d.archived_by),
        'asset_count_in_library', (select count(*) from public.unified_assets a where a.dataset_id = d.id)),
    'import', v_log,
    'review', v_review);
end $$;

create or replace function public.admin_unified_import_history(
  p_creator_id text default null, p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_lim integer := least(greatest(coalesce(p_limit, 50), 1), 200); v_off integer := greatest(coalesce(p_offset, 0), 0); v_total integer; v_rows jsonb;
begin
  perform public._require_admin();
  select count(*)::integer into v_total from public.unified_uploads u
   where u.source = 'admin_import' and (p_creator_id is null or u.creator_id = p_creator_id);

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'received_at', x.received_at, 'status', x.status, 'creator_id', x.creator_id, 'label', x.label, 'searched_at', x.searched_at,
           'item_count', x.item_count, 'payload_sha256', x.payload_sha256, 'flags', to_jsonb(x.flags), 'reject_reason', x.reject_reason, 'app_version', x.app_version,
           'admin_email', (select p.email from public.profiles p where p.id = x.user_id),
           'dataset_id', (select d.id from public.unified_datasets d where d.import_id = x.id),
           'dataset_status', (select d.status from public.unified_datasets d where d.import_id = x.id))
         order by x.received_at desc, x.id desc), '[]'::jsonb)
    into v_rows
    from (select u.* from public.unified_uploads u
           where u.source = 'admin_import' and (p_creator_id is null or u.creator_id = p_creator_id)
           order by u.received_at desc, u.id desc limit v_lim offset v_off) x;

  return jsonb_build_object('total', v_total, 'limit', v_lim, 'offset', v_off, 'rows', v_rows);
end $$;

create or replace function public.admin_unified_library_stats() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  return jsonb_build_object(
    'library_version', public._unified_library_version(),
    'contributors_total',   (select count(*) from public.unified_profiles),
    'contributors_enabled', (select count(*) from public.unified_profiles p where p.enabled),
    'contributors_active',  (select count(distinct d.creator_id) from public.unified_datasets d where d.status = 'active'),
    'datasets', jsonb_build_object(
        'active',    (select count(*) from public.unified_datasets d where d.status = 'active'),
        'candidate', (select count(*) from public.unified_datasets d where d.status = 'candidate'),
        'archived',  (select count(*) from public.unified_datasets d where d.status = 'archived'),
        'stored_bytes', (select coalesce(sum(d.payload_bytes), 0) from public.unified_datasets d)),
    'assets_total', (select count(*) from public.unified_assets),
    'assets_by_category', (select coalesce(jsonb_object_agg(g.category, g.n), '{}'::jsonb)
                             from (select a.category, count(*) as n from public.unified_assets a group by a.category) g),
    'snapshots_total', (select count(*) from public.unified_asset_snapshots),
    'last_activation_at', (select max(d.activated_at) from public.unified_datasets d),
    'last_import_at', (select max(u.received_at) from public.unified_uploads u where u.source = 'admin_import'));
end $$;

create or replace function public.admin_unified_export_dataset(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d public.unified_datasets;
begin
  perform public._require_admin();
  select * into d from public.unified_datasets x where x.id = p_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  return jsonb_build_object('ok', true, 'dataset_id', d.id, 'creator_id', d.creator_id, 'version', d.version, 'status', d.status,
    'file_name', 'metazone-dataset-' || d.creator_id || '-v' || d.version || '.json',
    'payload', d.payload);                                                                -- the complete stored package, exactly as validated
end $$;

-- ====================================================================== E. security: closed by default, only the admin_* functions are granted
revoke all on function
  public._unified_dataset_name(jsonb, text), public._unified_refresh_profile(text), public._unified_import_analyze(jsonb),
  public._unified_archive_internal(bigint), public._unified_activate_internal(bigint),
  public.admin_unified_import_preview(jsonb), public.admin_unified_import_confirm(jsonb, text, boolean),
  public.admin_unified_dataset_approve(bigint, text), public.admin_unified_dataset_reject(bigint, text),
  public.admin_unified_dataset_archive(bigint, text), public.admin_unified_dataset_restore(bigint, text),
  public.admin_unified_dataset_delete(bigint),
  public.admin_unified_list_contributors(text, integer, integer), public.admin_unified_list_datasets(text, text, integer, integer),
  public.admin_unified_get_dataset(bigint), public.admin_unified_import_history(text, integer, integer),
  public.admin_unified_library_stats(), public.admin_unified_export_dataset(bigint)
  from public, anon, authenticated;

grant execute on function
  public.admin_unified_import_preview(jsonb), public.admin_unified_import_confirm(jsonb, text, boolean),
  public.admin_unified_dataset_approve(bigint, text), public.admin_unified_dataset_reject(bigint, text),
  public.admin_unified_dataset_archive(bigint, text), public.admin_unified_dataset_restore(bigint, text),
  public.admin_unified_dataset_delete(bigint),
  public.admin_unified_list_contributors(text, integer, integer), public.admin_unified_list_datasets(text, text, integer, integer),
  public.admin_unified_get_dataset(bigint), public.admin_unified_import_history(text, integer, integer),
  public.admin_unified_library_stats(), public.admin_unified_export_dataset(bigint)
  to authenticated;                                    -- admin_* refuse non-admins inside (_require_admin); the _unified_* helpers stay closed

commit;
