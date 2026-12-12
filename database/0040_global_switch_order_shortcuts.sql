-- MetaZone V8 Part 21: Global Switch rule, page order, Admin shortcut storage removed (R24, R25, R26; D13, D14, D17, D18).
-- NEW file: runs on a live database as a plain additive, re-runnable file (after 0038 and 0039 / V8_00_REMOVE_OLD.sql) and is entry 0040 of the clean list.
--   1. Global Switch rule (D13). The rule "master switch OFF = off for everybody, a per-user ON cannot revive it" is ALREADY what the database
--      does (old 0013 / clean 0011 changed it, deliberately). This file restates _page_enabled() with the identical body so every database ends with it,
--      and adds the boolean `global_off` to admin_list_pages() and admin_get_user_pages() (all existing keys kept) so the Admin does not compute it.
--      NOTHING stored changes (D14): enabled_free / enabled_premium / user_page_overrides keep their values; turning the Global Switch back on restores them.
--   2. Page order (D17): dashboard 10, meta 20, prompt 30, embed 40, p2p 50, automation 60, tracker 70, addon_tools 75, settings 80, appearance 90.
--      Only sort_order changes, one control_audit row (action page_order) per page whose order really changed.
--   3. Admin shortcut storage (D18): drops get_my_dashboard_shortcuts(), admin_set_dashboard_shortcuts(text[]) and _dashboard_shortcuts_problem(text[]).
--      The app_config row 'dashboard_shortcuts' is KEPT (data is not deleted; Part 31 decides). Until the app of Part 23 stops asking, the desktop app's
--      shortcut refresh gets an error and keeps its last cached list (that call is best-effort and fail-open).
begin;

do $$ begin
  if to_regclass('public.page_flags') is null
     or to_regprocedure('public._audit(text,text,jsonb)') is null
     or to_regprocedure('public._page_protected(text)') is null
     or to_regprocedure('public.mz_plan(uuid)') is null then
    raise exception '0040 needs the page-control migrations (page_flags, _audit, _page_protected, mz_plan): run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== 1. the rule (same body as 0011) + global_off
create or replace function public._page_enabled(p_user uuid, p_page text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select case
              when public._page_protected(f.page_key) then true                       -- Home / Settings: always on
              when not f.enabled then false                                           -- Global Switch OFF: off for everybody, per-user settings ignored
              else coalesce(
                     (select o.enabled from public.user_page_overrides o where o.user_id = p_user and o.page_key = f.page_key),
                     case when public.mz_plan(p_user) = 'premium' then f.enabled_premium else f.enabled_free end)
            end
       from public.page_flags f where f.page_key = p_page),
    true)
$$;

create or replace function public.admin_list_pages() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  return coalesce((select jsonb_agg(jsonb_build_object(
            'page_key', f.page_key, 'label', f.label, 'kind', f.kind, 'enabled', f.enabled, 'locked', f.locked,
            'protected', public._page_protected(f.page_key),
            'global_off', (not f.enabled and not public._page_protected(f.page_key)),
            'enabled_free', f.enabled_free, 'enabled_premium', f.enabled_premium,
            'updated_at', f.updated_at, 'updated_by_email', (select p.email from public.profiles p where p.id = f.updated_by),
            'overrides_on',  (select count(*) from public.user_page_overrides o where o.page_key = f.page_key and o.enabled),
            'overrides_off', (select count(*) from public.user_page_overrides o where o.page_key = f.page_key and not o.enabled))
          order by f.sort_order, f.page_key) from public.page_flags f where f.page_key <> 'settings'), '[]'::jsonb);
end $$;

create or replace function public.admin_get_user_pages(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_plan text;
begin
  perform public._require_admin();
  if not exists (select 1 from public.profiles where id = p_user) then raise exception 'unknown user'; end if;
  v_plan := public.mz_plan(p_user);
  return coalesce((select jsonb_agg(jsonb_build_object(
            'page_key', f.page_key, 'label', f.label, 'kind', f.kind, 'locked', f.locked, 'protected', public._page_protected(f.page_key),
            'global_enabled', f.enabled,
            'global_off', (not f.enabled and not public._page_protected(f.page_key)),
            'plan', v_plan,
            'plan_enabled', f.enabled and case when v_plan = 'premium' then f.enabled_premium else f.enabled_free end,
            'override', (select o.enabled from public.user_page_overrides o where o.user_id = p_user and o.page_key = f.page_key),
            'effective', public._page_enabled(p_user, f.page_key))
          order by f.sort_order, f.page_key) from public.page_flags f where f.page_key <> 'settings'), '[]'::jsonb);
end $$;

-- ====================================================================== 2. page order (D17)
with want(page_key, sort_order) as (values
  ('dashboard', 10), ('meta', 20), ('prompt', 30), ('embed', 40), ('p2p', 50), ('automation', 60),
  ('tracker', 70), ('addon_tools', 75), ('settings', 80), ('appearance', 90)),
old as (
  select f.page_key, f.sort_order as was, w.sort_order as now
    from public.page_flags f join want w on w.page_key = f.page_key
   where f.sort_order is distinct from w.sort_order
),
upd as (
  update public.page_flags f set sort_order = o.now
    from old o where f.page_key = o.page_key
  returning f.page_key, o.was, o.now
)
select public._audit('page_order', upd.page_key, jsonb_build_object('migration', '0040', 'from', upd.was, 'to', upd.now)) from upd;

-- ====================================================================== 3. Admin shortcut storage removed (data kept)
drop function if exists public.admin_set_dashboard_shortcuts(text[]);
drop function if exists public.get_my_dashboard_shortcuts();
drop function if exists public._dashboard_shortcuts_problem(text[]);

-- ====================================================================== privileges
-- create or replace keeps the grants the functions already had (admin_list_pages, admin_get_user_pages: authenticated; _page_enabled: none).
commit;
