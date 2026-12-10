-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0046. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0046 (v1.0.1, Unified Search Part 14): CONTRIBUTOR ADMINISTRATION. Run AFTER 0045 (needs 0013 and 0039-0043; 0044 / 0045 are not required by it).
-- Forward-only, idempotent (create or replace), ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/. Migrations 0039-0045 are untouched.
--
-- WHAT THIS IS. Only functions (no table, column, policy or trigger change). The Admin Panel has no table access (RLS on, no grants), and 0043 has no function for the
-- three contributor operations, so they need these three admin RPCs. Same pattern as 0043: security definer, fixed search_path, _require_admin() FIRST, then the ONE
-- advisory lock 'mz_unified_datasets' (every writing RPC takes it, so none of these can interleave with an import / approve / archive / restore), one control_audit row
-- per real change. No function takes a user id. Expected refusals are NORMAL RETURNS {ok:false, code}; unexpected errors RAISE and roll the call back.
--
--   admin_unified_contributor_set_enabled(p_creator_id, p_enabled)   true = visible to users (when it also has an active dataset), false = hidden, data kept.
--   admin_unified_contributor_rename(p_creator_id, p_name)           sets unified_profiles.name.
--   admin_unified_contributor_delete(p_creator_id, p_confirm)        removes the contributor: all its stored dataset versions (archived and candidate) and its profile.
--
-- RULES
--   * Common: p_creator_id must be 5-12 digits ({ok:false, code:'bad_request'} otherwise). Enable / rename need an existing profile row (a profile is created when a
--     dataset is first activated); without one: code 'no_profile'. A change that changes nothing returns {ok:true, changed:false} and writes no audit row / no version bump.
--   * ENABLE / DISABLE. Sets unified_profiles.enabled and last_update. Users see only enabled profiles WITH an active dataset (0045), so this changes what users see: it
--     calls _unified_bump_library_version() (the rule recorded in 0042 / 0043) and the answer carries the new library_version. Activation never touches `enabled`, so a
--     disabled contributor stays hidden when a new version is approved or an old one restored. Datasets, assets and snapshots are not touched.
--   * RENAME. p_name is cleaned with _unified_clean_text (control / bidi characters removed, ends trimmed), runs of spaces collapse to one, then: empty -> 'empty_name',
--     longer than 120 characters -> 'name_too_long' (refused, never cut). Names are not unique. The name is shown to users (result cards, contributor lookup), so a real
--     change bumps library_version. NOTE: the 0043 "newest data wins" rule still applies at activation: approving / restoring a dataset whose searched_at is the newest of the
--     contributor and whose name differs REPLACES a name set here (an empty name from the file never does). Renaming is a correction of the CURRENT name, not a lock.
--   * DELETE. Safeguards, all enforced here: (1) p_confirm must equal p_creator_id exactly ('confirmation_mismatch'); (2) a contributor with an ACTIVE dataset is refused
--     ('has_active_dataset', the answer names the dataset): archive it first, as for a single dataset (0042 trigger: an active dataset can never be deleted), so the
--     contributor has already left the library and users are not affected by the deletion; (3) nothing exists for the id -> 'not_found'. Then, in this one transaction:
--     any leftover asset rows of THIS contributor (defensive; an archived-only contributor has none), every dataset version of THIS contributor (archived and the pending
--     candidate), and the profile row. Every statement is keyed by the creator_id, so no other contributor is touched.
--     KEPT ON PURPOSE: unified_asset_snapshots (the daily download history; no FK to assets since 0042; the history is never removed by a lifecycle action, and a later
--     re-import of the same asset ids continues it) and the admin import log unified_uploads (history of what was imported; it has no FK to datasets or profiles).
--     This deliberately differs from the older plan wording "orphan snapshots are removed": Part 14 is told not to damage historical download records.
--     The Admin UI makes the admin download a backup of every version FIRST (the same export function as the library backup); the server cannot see a download, so the
--     backup is a UI step and the typed id is the server-side safeguard. Deleting changes nothing users can see (no active dataset, no assets), so no version bump.
--     A contributor that is imported again later is created from scratch (enabled by default, version numbers start again at 1).
--   * AUDIT: control_audit rows unified_contributor_enable / _disable / _rename / _delete with creator_id, old / new values and, for delete, what was removed.
--
-- NOT VERIFIED (nothing was run; all for T2): that this file parses; the 0042 guard trigger when the datasets of a contributor are deleted in one statement; that
-- _unified_clean_text is callable from these definer functions; the lock interplay with a concurrent import; the audit rows; the grants.

begin;

do $$ begin
  if to_regprocedure('public._require_admin()') is null
     or to_regprocedure('public._audit(text, text, jsonb)') is null
     or to_regprocedure('public._unified_clean_text(text)') is null
     or to_regprocedure('public._unified_bump_library_version()') is null
     or to_regprocedure('public._unified_library_version()') is null
     or to_regclass('public.unified_profiles') is null
     or to_regclass('public.unified_datasets') is null
     or to_regclass('public.unified_assets') is null
     or to_regclass('public.unified_asset_snapshots') is null then
    raise exception '0046 needs 0013 and 0039-0043 (Unified Search datasets): run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== A. enable / disable
create or replace function public.admin_unified_contributor_set_enabled(p_creator_id text, p_enabled boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_p public.unified_profiles; v_ver bigint;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  if p_creator_id is null or p_creator_id !~ '^[0-9]{5,12}$' or p_enabled is null then
    return jsonb_build_object('ok', false, 'code', 'bad_request');
  end if;
  select * into v_p from public.unified_profiles x where x.creator_id = p_creator_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'no_profile'); end if;
  if v_p.enabled = p_enabled then
    return jsonb_build_object('ok', true, 'changed', false, 'creator_id', p_creator_id, 'enabled', v_p.enabled, 'library_version', public._unified_library_version());
  end if;
  update public.unified_profiles set enabled = p_enabled, last_update = now() where creator_id = p_creator_id;
  v_ver := public._unified_bump_library_version();                                       -- what users can see changed
  perform public._audit(case when p_enabled then 'unified_contributor_enable' else 'unified_contributor_disable' end, 'unified_contributor:' || p_creator_id,
    jsonb_build_object('creator_id', p_creator_id, 'name', v_p.name, 'enabled', p_enabled));
  return jsonb_build_object('ok', true, 'changed', true, 'creator_id', p_creator_id, 'enabled', p_enabled, 'library_version', v_ver);
end $$;

-- ====================================================================== B. rename
create or replace function public.admin_unified_contributor_rename(p_creator_id text, p_name text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_p public.unified_profiles; v_name text; v_ver bigint;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  if p_creator_id is null or p_creator_id !~ '^[0-9]{5,12}$' then
    return jsonb_build_object('ok', false, 'code', 'bad_request');
  end if;
  v_name := regexp_replace(public._unified_clean_text(p_name), ' {2,}', ' ', 'g');
  if v_name = '' then return jsonb_build_object('ok', false, 'code', 'empty_name'); end if;
  if char_length(v_name) > 120 then return jsonb_build_object('ok', false, 'code', 'name_too_long', 'limit', 120, 'length', char_length(v_name)); end if;
  select * into v_p from public.unified_profiles x where x.creator_id = p_creator_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'no_profile'); end if;
  if v_p.name = v_name then
    return jsonb_build_object('ok', true, 'changed', false, 'creator_id', p_creator_id, 'name', v_p.name, 'library_version', public._unified_library_version());
  end if;
  update public.unified_profiles set name = v_name, last_update = now() where creator_id = p_creator_id;
  v_ver := public._unified_bump_library_version();                                       -- the name is shown to users
  perform public._audit('unified_contributor_rename', 'unified_contributor:' || p_creator_id,
    jsonb_build_object('creator_id', p_creator_id, 'old_name', v_p.name, 'new_name', v_name));
  return jsonb_build_object('ok', true, 'changed', true, 'creator_id', p_creator_id, 'name', v_name, 'previous_name', v_p.name, 'library_version', v_ver);
end $$;

-- ====================================================================== C. delete
create or replace function public.admin_unified_contributor_delete(p_creator_id text, p_confirm text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_p        public.unified_profiles;
  v_has_p    boolean;
  v_active   bigint;
  v_n_ds     integer;
  v_n_cand   integer;
  v_items    bigint;
  v_assets   integer;
  v_vers     jsonb;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  if p_creator_id is null or p_creator_id !~ '^[0-9]{5,12}$' then
    return jsonb_build_object('ok', false, 'code', 'bad_request');
  end if;
  if p_confirm is distinct from p_creator_id then
    return jsonb_build_object('ok', false, 'code', 'confirmation_mismatch');
  end if;

  select * into v_p from public.unified_profiles x where x.creator_id = p_creator_id for update;
  v_has_p := found;
  perform 1 from public.unified_datasets d where d.creator_id = p_creator_id for update;     -- lock this contributor's dataset rows
  if not v_has_p and not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  select d.id into v_active from public.unified_datasets d where d.creator_id = p_creator_id and d.status = 'active';
  if v_active is not null then
    return jsonb_build_object('ok', false, 'code', 'has_active_dataset', 'dataset_id', v_active);
  end if;

  select count(*)::integer, (count(*) filter (where d.status = 'candidate'))::integer, coalesce(sum(d.item_count), 0),
         coalesce(jsonb_agg(jsonb_build_object('dataset_id', d.id, 'version', d.version, 'status', d.status, 'items', d.item_count) order by d.version), '[]'::jsonb)
    into v_n_ds, v_n_cand, v_items, v_vers
    from public.unified_datasets d where d.creator_id = p_creator_id;

  delete from public.unified_assets a where a.creator_id = p_creator_id;                  -- defensive: none exist without an active dataset
  get diagnostics v_assets = row_count;
  delete from public.unified_datasets d where d.creator_id = p_creator_id;                -- archived + candidate only (no active one is left; the 0042 guard agrees)
  delete from public.unified_profiles p where p.creator_id = p_creator_id;                -- snapshots and the import log stay

  perform public._audit('unified_contributor_delete', 'unified_contributor:' || p_creator_id,
    jsonb_build_object('creator_id', p_creator_id, 'name', case when v_has_p then v_p.name else null end, 'enabled', case when v_has_p then v_p.enabled else null end,
                       'datasets_deleted', v_n_ds, 'candidates_deleted', v_n_cand, 'items_in_deleted_datasets', v_items, 'assets_removed', v_assets,
                       'versions', v_vers, 'snapshots_kept', true, 'import_log_kept', true));
  return jsonb_build_object('ok', true, 'creator_id', p_creator_id, 'datasets_deleted', v_n_ds, 'candidates_deleted', v_n_cand, 'items_in_deleted_datasets', v_items,
                            'assets_removed', v_assets, 'profile_deleted', v_has_p, 'snapshots_kept', true);
end $$;

-- ====================================================================== D. security: closed by default, only these admin_* functions are granted
revoke all on function
  public.admin_unified_contributor_set_enabled(text, boolean),
  public.admin_unified_contributor_rename(text, text),
  public.admin_unified_contributor_delete(text, text)
  from public, anon, authenticated;

grant execute on function
  public.admin_unified_contributor_set_enabled(text, boolean),
  public.admin_unified_contributor_rename(text, text),
  public.admin_unified_contributor_delete(text, text)
  to authenticated;                                    -- admin_* refuse non-admins inside (_require_admin)

commit;
