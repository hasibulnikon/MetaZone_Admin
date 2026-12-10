-- =====================================================================================================================================
-- V8_00_REMOVE_OLD.sql   (MetaZone V8, Part 7)
-- Removes every database object of the OLD add-on system, Upcoming Features and API Provider Announcements from a LIVE database.
-- Run it once in the Supabase SQL editor. One transaction, safe to run twice (every statement is "if exists"), changes nothing else.
--
-- WHAT IT DROPS (the list was taken from a real run of the old chain 0001..0047 against the new chain, not typed from memory)
--   Old add-on system   tables  addon_releases, addon_active_release, addon_release_tombstones, addons
--                       functions  addon_catalog, addon_history, admin_list_addon_releases, admin_publish_addon, admin_yank_addon (3 and 4 args),
--                                  admin_get_addon_selection, admin_set_addon_active, admin_clear_addon_active, admin_restore_previous_addon_active,
--                                  admin_list_addons, admin_upsert_addon, admin_delete_addon, admin_delete_addon_release, admin_replace_addon_release,
--                                  admin_withdraw_addon, _addon_block_reason, _addon_effective_version, _set_addon_selection, _guard_deleted_release,
--                                  mz_addon_object_allowed, _mz_ver
--                       Storage  policies mz_addons_select / _insert / _update / _delete, and the bucket 'addons' (see the NOTICE at the end)
--                       page_flags rows with kind = 'addon' (+ their user_page_overrides); page_flags.kind then only allows 'page'
--   Bookkeeping that only served it   tables retired_page_keys, retired_addon_ids; functions _skip_retired_page_key, _refuse_retired_addon_id;
--                       trigger mz_skip_retired_page_key on page_flags
--   Upcoming Features   table upcoming_features; functions get_upcoming_features, admin_list_upcoming_features, admin_upsert_upcoming_feature,
--                       admin_set_upcoming_feature_status, admin_set_upcoming_feature_archived, admin_reorder_upcoming_features,
--                       admin_delete_upcoming_feature, _upcoming_promote_on_release
--   API Provider Announcements   tables api_provider_announcements, api_provider_announcement_reads; functions get_api_provider_announcements,
--                       set_api_provider_announcement_state, admin_list_api_provider_announcements, admin_upsert_api_provider_announcement,
--                       admin_set_api_provider_announcement_status, admin_delete_api_provider_announcement
--
-- WHAT IT NEVER TOUCHES
--   Addon Tools (addon_tools_* tables / functions, bucket 'addon-tools', policies mz_addon_tools_*), page_flags rows of real pages,
--   control_audit, profiles, plans, usage, AI providers, unified search. public.mz_addon_admin() STAYS: the 'ai-providers' Storage policies use it.
--   No CASCADE is used: if something unexpected depends on an object, the script stops and nothing is changed.
--
-- THE FILES OF THE OLD BUCKET: Supabase may refuse SQL deletes on storage.objects. The script tries; if it is refused it prints a NOTICE.
--   Then empty the bucket 'addons' in Dashboard -> Storage and delete it there.
-- =====================================================================================================================================
begin;

-- ---------------------------------------------------------------- 1. trigger on a kept table
drop trigger if exists mz_skip_retired_page_key on public.page_flags;

-- ---------------------------------------------------------------- 2. Storage policies of the old bucket (they call mz_addon_object_allowed)
do $$ begin
  if to_regclass('storage.objects') is not null then
    drop policy if exists mz_addons_select on storage.objects;
    drop policy if exists mz_addons_insert on storage.objects;
    drop policy if exists mz_addons_update on storage.objects;
    drop policy if exists mz_addons_delete on storage.objects;
  end if;
end $$;

-- ---------------------------------------------------------------- 3. tables (their own triggers, indexes and policies go with them)
drop table if exists public.upcoming_features;
drop table if exists public.api_provider_announcement_reads;
drop table if exists public.api_provider_announcements;
drop table if exists public.addon_active_release;
drop table if exists public.addon_release_tombstones;
drop table if exists public.addon_releases;
drop table if exists public.addons;
drop table if exists public.retired_addon_ids;
drop table if exists public.retired_page_keys;

-- ---------------------------------------------------------------- 4. functions
drop function if exists public.addon_catalog(text);
drop function if exists public.addon_history(text);
drop function if exists public.admin_list_addon_releases();
drop function if exists public.admin_publish_addon(jsonb);
drop function if exists public.admin_yank_addon(text, text, boolean);
drop function if exists public.admin_yank_addon(text, text, boolean, bigint);
drop function if exists public.admin_get_addon_selection();
drop function if exists public.admin_set_addon_active(text, text, bigint);
drop function if exists public.admin_clear_addon_active(text, bigint);
drop function if exists public.admin_restore_previous_addon_active(text, bigint);
drop function if exists public.admin_list_addons();
drop function if exists public.admin_upsert_addon(text, text, text);
drop function if exists public.admin_delete_addon(text, text);
drop function if exists public.admin_delete_addon_release(text, text, bigint);
drop function if exists public.admin_replace_addon_release(jsonb);
drop function if exists public.admin_withdraw_addon(text, bigint);
drop function if exists public._addon_block_reason(text, text);
drop function if exists public._addon_effective_version(text);
drop function if exists public._set_addon_selection(text, text, text, bigint, text);
drop function if exists public._guard_deleted_release();
drop function if exists public.mz_addon_object_allowed(text);
drop function if exists public._mz_ver(text);
drop function if exists public._skip_retired_page_key();
drop function if exists public._refuse_retired_addon_id();

drop function if exists public._upcoming_promote_on_release();
drop function if exists public.get_upcoming_features();
drop function if exists public.admin_list_upcoming_features();
drop function if exists public.admin_upsert_upcoming_feature(uuid, text, text, text, integer, timestamptz);
drop function if exists public.admin_upsert_upcoming_feature(uuid, text, text, text, integer, timestamptz, text);
drop function if exists public.admin_set_upcoming_feature_status(uuid, text, timestamptz);
drop function if exists public.admin_set_upcoming_feature_archived(uuid, boolean, timestamptz);
drop function if exists public.admin_reorder_upcoming_features(uuid[]);
drop function if exists public.admin_delete_upcoming_feature(uuid);

drop function if exists public.get_api_provider_announcements();
drop function if exists public.set_api_provider_announcement_state(uuid, text);
drop function if exists public.admin_list_api_provider_announcements();
drop function if exists public.admin_upsert_api_provider_announcement(uuid, text, text, text, text, timestamptz);
drop function if exists public.admin_set_api_provider_announcement_status(uuid, text, timestamptz);
drop function if exists public.admin_delete_api_provider_announcement(uuid);

-- ---------------------------------------------------------------- 5. page_flags: only real pages are left
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'page_flags' and column_name = 'kind') then
    delete from public.user_page_overrides where page_key in (select page_key from public.page_flags where kind = 'addon');
    delete from public.page_flags where kind = 'addon';
    alter table public.page_flags drop constraint if exists page_flags_kind_check;
    alter table public.page_flags add constraint page_flags_kind_check check (kind in ('page'));
  end if;
end $$;

-- ---------------------------------------------------------------- 6. the old Storage bucket (best effort: never fails the script)
do $$
declare n bigint := 0;
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    return;                                         -- no Storage schema here (plain Postgres): nothing to do
  end if;
  if not exists (select 1 from storage.buckets where id = 'addons') then
    return;
  end if;
  begin
    select count(*) into n from storage.objects where bucket_id = 'addons';
    delete from storage.objects where bucket_id = 'addons';
    delete from storage.buckets where id = 'addons';
    raise notice 'bucket "addons" removed (% file(s)).', n;
  exception when others then
    raise notice 'bucket "addons" NOT removed (%). Empty and delete it in Dashboard -> Storage (% file(s) inside).', sqlerrm, n;
  end;
end $$;

commit;

-- ---------------------------------------------------------------- result: one row, read it in the SQL editor
select
  (select count(*) from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind = 'r'
      and c.relname in ('addons','addon_releases','addon_active_release','addon_release_tombstones','upcoming_features',
                        'api_provider_announcements','api_provider_announcement_reads','retired_page_keys','retired_addon_ids')) as old_tables_left,
  (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
      and (p.proname in ('addon_catalog','addon_history','admin_publish_addon','admin_yank_addon','admin_list_addon_releases','admin_list_addons',
                         'admin_upsert_addon','admin_delete_addon','admin_delete_addon_release','admin_replace_addon_release','admin_withdraw_addon',
                         'admin_get_addon_selection','admin_set_addon_active','admin_clear_addon_active','admin_restore_previous_addon_active',
                         '_addon_block_reason','_addon_effective_version','_set_addon_selection','_guard_deleted_release','mz_addon_object_allowed','_mz_ver',
                         'get_upcoming_features','get_api_provider_announcements','set_api_provider_announcement_state')) ) as old_functions_left,
  (select count(*) from public.page_flags where kind <> 'page') as addon_page_rows_left,
  (select count(*) from pg_tables where schemaname = 'public' and tablename like 'addon\_tools\_%') as addon_tools_tables_kept,
  (select count(*) from public.page_flags) as page_rows_kept;
