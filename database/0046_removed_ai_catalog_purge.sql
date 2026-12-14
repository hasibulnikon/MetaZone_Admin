-- 0046 (V5 Part 27, app version stays v1.0.2): permanent Delete for Admin Panel -> API Configuration -> Removed Providers & Models.
-- FORWARD-ONLY, idempotent (CREATE OR REPLACE), one transaction. Run AFTER 0001..0045. NOT APPLIED to any database yet: prepared for review; apply it yourself
-- in the Supabase SQL Editor. It changes no earlier migration file, no table, no column and no existing function.
--
-- WHY
--   0019 made "Remove" an archive: a removed provider / model stays in the database and can always be restored. Nothing could delete an archived row for
--   good. These two functions add exactly that, and ONLY for rows that are already in the Removed list.
--
-- WHAT IT ADDS (nothing is replaced)
--   admin_purge_removed_ai_provider(p_key text)                    permanently deletes ONE archived provider
--   admin_purge_removed_ai_model(p_provider text, p_model text)    permanently deletes ONE archived model that was removed on its own
--
-- RULES
--   * Admin only: both start with public._require_admin(); non-admins get 'forbidden'. Closed to anon / public, granted to authenticated like their siblings.
--   * Only what is in the archive: an active provider / model is refused ('provider_not_removed' / 'model_not_removed'); an unknown key is 'unknown_provider' /
--     'unknown_model'. There is no force flag.
--   * A model that was removed together with its provider ('archived_with_provider') is not listed under Removed Models and cannot be purged on its own
--     ('model_removed_with_provider'): purge the provider instead.
--   * Refused while a force update (0017) is active for that provider / model, exactly like archiving ('..._has_active_force_update'). Nothing is cancelled silently.
--   * Provider purge deletes, in this order: the provider's force-update job rows (finished history; their per-device targets go with them), its package ROWS,
--     the provider row (its models and its OpenAI-compatible connection row go with it by the existing cascade) and its ai_access mirror rows.
--     Model purge deletes the model row and its ai_access mirror row. Model-scope force-update history rows of a purged model are kept (history only).
--   * Never touched: users' API keys, users' preferences, packages installed on users' PCs (all live on the PCs), any active provider / model, any other table.
--   * Storage files of the deleted packages are NOT deleted here (SQL does not remove Storage objects). The function RETURNS their paths in 'storage_paths'
--     so the Admin page can remove them the way it already does when a single package is deleted; if that step fails the files are only orphaned (nothing reads them).
--   * Repeat-safe: after a purge the key is simply unknown ('unknown_provider' / 'unknown_model'); nothing else changes.
--   * A purged key may be added again as a brand-new provider / model (0019's 'provider_is_archived' / 'model_is_archived' refusal stops applying because the
--     archived row no longer exists). Restore Default Providers (0018) will also add back a purged DEFAULT provider / model, as it does for any missing one.
--   * One audit row (public._audit) per purge with the counts. The result carries the refreshed 'catalog' and 'removed' lists like the archive / restore functions.
begin;

do $$ begin
  if to_regprocedure('public.admin_archive_ai_provider(text)') is null or to_regprocedure('public.admin_list_removed_ai_catalog()') is null
     or to_regprocedure('public._ai_removed_json()') is null then
    raise exception '0046 stopped: migration 0019 (removed_providers_models_archive) has not been applied. Nothing was changed.' using errcode = '55000';
  end if;
  if to_regclass('public.ai_force_update_jobs') is null or to_regclass('public.ai_provider_packages') is null or to_regclass('public.ai_access') is null then
    raise exception '0046 stopped: migrations 0008 / 0016 / 0017 have not been applied. Nothing was changed.' using errcode = '55000';
  end if;
  if to_regprocedure('public._require_admin()') is null or to_regprocedure('public._audit(text,text,jsonb)') is null then
    raise exception '0046 stopped: _require_admin / _audit are missing. Nothing was changed.' using errcode = '55000';
  end if;
end $$;

-- ------------------------------------------------------------------ permanent delete: one removed provider
create or replace function public.admin_purge_removed_ai_provider(p_key text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.ai_providers%rowtype; n_models integer; n_pkgs integer; n_jobs integer; paths jsonb;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('metazone.restore_default_ai_catalog'));                 -- serialise with Restore Default Providers
  select * into p from public.ai_providers where provider_key = p_key for update;
  if not found then raise exception 'unknown_provider'; end if;
  if p.archived_at is null then
    raise exception 'provider_not_removed: only a provider in Removed Providers & Models can be deleted permanently';
  end if;
  if exists (select 1 from public.ai_force_update_jobs where provider_key = p_key and status = 'active') then
    raise exception 'provider_has_active_force_update: cancel its force update first';
  end if;
  if exists (select 1 from public.ai_provider_models where provider_key = p_key and archived_at is null) then
    raise exception 'provider_has_active_model: nothing was deleted';                              -- cannot happen through the Admin (0019 keeps them archived); defensive
  end if;

  select count(*) into n_models from public.ai_provider_models where provider_key = p_key;
  select count(*), coalesce(jsonb_agg(storage_path order by storage_path), '[]'::jsonb) into n_pkgs, paths
    from public.ai_provider_packages where provider_key = p_key;

  with d as (delete from public.ai_force_update_jobs
              where provider_key = p_key or package_id in (select id from public.ai_provider_packages where provider_key = p_key)
              returning 1)                                                                          -- their device targets cascade; jobs point at packages, so they go first
    select count(*) into n_jobs from d;
  delete from public.ai_provider_packages where provider_key = p_key;
  delete from public.ai_providers where provider_key = p_key;                                       -- models + openai-compatible connection row cascade
  delete from public.ai_access where provider = p_key;                                              -- the mirror rows older apps read

  perform public._audit('purge_ai_provider', p_key, jsonb_build_object('models_deleted', n_models, 'packages_deleted', n_pkgs, 'jobs_deleted', n_jobs));
  return jsonb_build_object('purged', true, 'provider', p_key, 'models_deleted', n_models, 'packages_deleted', n_pkgs, 'jobs_deleted', n_jobs,
                            'storage_paths', paths, 'catalog', public._ai_catalog_json(true), 'removed', public._ai_removed_json());
end $$;

-- ------------------------------------------------------------------ permanent delete: one model that was removed on its own
create or replace function public.admin_purge_removed_ai_model(p_provider text, p_model text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare m public.ai_provider_models%rowtype;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('metazone.restore_default_ai_catalog'));
  select * into m from public.ai_provider_models where provider_key = p_provider and model_id = p_model for update;
  if not found then raise exception 'unknown_model'; end if;
  if m.archived_at is null then
    raise exception 'model_not_removed: only a model in Removed Providers & Models can be deleted permanently';
  end if;
  if m.archived_with_provider then
    raise exception 'model_removed_with_provider: it was removed together with provider %; delete that provider instead', p_provider;
  end if;
  if exists (select 1 from public.ai_force_update_jobs where provider_key = p_provider and scope = 'model' and model_id = p_model and status = 'active') then
    raise exception 'model_has_active_force_update: cancel its force update first';
  end if;

  delete from public.ai_provider_models where provider_key = p_provider and model_id = p_model;
  delete from public.ai_access where provider = p_provider and model = p_model;

  perform public._audit('purge_ai_model', p_provider, jsonb_build_object('model', p_model));
  return jsonb_build_object('purged', true, 'provider', p_provider, 'model', p_model,
                            'catalog', public._ai_catalog_json(true), 'removed', public._ai_removed_json());
end $$;

-- ------------------------------------------------------------------ privileges: same pattern as every other admin_* function (the _require_admin() call is the gate)
revoke all on function public.admin_purge_removed_ai_provider(text), public.admin_purge_removed_ai_model(text, text) from public, anon, authenticated;
grant execute on function public.admin_purge_removed_ai_provider(text), public.admin_purge_removed_ai_model(text, text) to authenticated;

commit;
