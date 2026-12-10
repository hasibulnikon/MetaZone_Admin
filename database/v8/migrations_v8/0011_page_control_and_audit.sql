-- MetaZone V8 clean migration list. Split from 0013: page control stays, the add-on selection part (B) is dropped.
-- Built from old migration 0013 part A (page control, audit, protected pages). Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- ====================================================================== audit
create table if not exists public.control_audit (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  actor       uuid,
  actor_email text,
  action      text not null,
  target      text not null,
  detail      jsonb not null default '{}'::jsonb      -- keys, versions, booleans only: never secrets
);
alter table public.control_audit enable row level security;
revoke all on public.control_audit from public, anon, authenticated;
revoke all on sequence public.control_audit_id_seq from public, anon, authenticated;

create or replace function public._audit(p_action text, p_target text, p_detail jsonb default '{}'::jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.control_audit(actor, actor_email, action, target, detail)
  values (auth.uid(), (select p.email from public.profiles p where p.id = auth.uid()), p_action, p_target, coalesce(p_detail, '{}'::jsonb));
  delete from public.control_audit where id < (select max(id) from public.control_audit) - 5000;     -- bounded: keep the last ~5000 rows
end $$;

create or replace function public.admin_list_control_audit(p_limit integer default 50) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  return coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'at', a.at, 'actor_email', a.actor_email, 'action', a.action,
                                                      'target', a.target, 'detail', a.detail) order by a.id desc)
                     from (select * from public.control_audit order by id desc limit least(greatest(coalesce(p_limit, 50), 1), 500)) a),
                  '[]'::jsonb);
end $$;

-- ====================================================================== A. protected pages
alter table public.page_flags add column if not exists updated_by uuid;

-- Home = 'dashboard'; Settings = 'appearance' and its API-manager section 'settings'. Anything flagged locked is protected too.
create or replace function public._page_protected(p_key text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(p_key in ('dashboard', 'appearance', 'settings'), false)
      or coalesce((select f.locked from public.page_flags f where f.page_key = p_key), false)
$$;

create or replace function public._guard_protected_page() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if old.page_key in ('dashboard', 'appearance', 'settings') or old.locked then
      raise exception 'This page cannot be removed (Home and Settings are protected).' using errcode = '23514';
    end if;
    return old;
  end if;
  if tg_op = 'UPDATE' and (old.page_key in ('dashboard', 'appearance', 'settings') or old.locked) then
    if new.page_key <> old.page_key then
      raise exception 'A protected page cannot be renamed.' using errcode = '23514';
    end if;
    if not (new.locked and new.enabled and new.enabled_free and new.enabled_premium) then
      raise exception 'This page cannot be switched off (Home and Settings are protected).' using errcode = '23514';
    end if;
  end if;
  if tg_op = 'INSERT' and new.page_key in ('dashboard', 'appearance', 'settings')
     and not (new.locked and new.enabled and new.enabled_free and new.enabled_premium) then
    raise exception 'This page cannot be switched off (Home and Settings are protected).' using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists mz_guard_protected_page on public.page_flags;
create trigger mz_guard_protected_page before insert or update or delete on public.page_flags
  for each row execute function public._guard_protected_page();

create or replace function public._guard_protected_override() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not new.enabled and public._page_protected(new.page_key) then
    raise exception 'This page cannot be switched off (Home and Settings are protected).' using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists mz_guard_protected_override on public.user_page_overrides;
create trigger mz_guard_protected_override before insert or update on public.user_page_overrides
  for each row execute function public._guard_protected_override();

-- Clean up any OFF override that was written for a protected page by hand before this migration (they were already ignored).
delete from public.user_page_overrides o where not o.enabled and public._page_protected(o.page_key);

-- ---- the one place the rule lives (see header: GLOBAL OFF now beats a per-user ON)
create or replace function public._page_enabled(p_user uuid, p_page text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select case
              when public._page_protected(f.page_key) then true                       -- Home / Settings: always on
              when not f.enabled then false                                           -- master switch OFF: off for everybody
              else coalesce(
                     (select o.enabled from public.user_page_overrides o where o.user_id = p_user and o.page_key = f.page_key),
                     case when public.mz_plan(p_user) = 'premium' then f.enabled_premium else f.enabled_free end)
            end
       from public.page_flags f where f.page_key = p_page),
    true)
$$;

-- ---- admin API: same signatures as before, plus protection by name, who/when and audit
create or replace function public.admin_set_page_enabled(p_key text, p_enabled boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.page_flags;
begin
  perform public._require_admin();
  select * into f from public.page_flags where page_key = p_key;
  if not found then raise exception 'unknown page'; end if;
  if public._page_protected(p_key) and not coalesce(p_enabled, true) then
    raise exception 'This page cannot be switched off.';
  end if;
  update public.page_flags set enabled = coalesce(p_enabled, true), updated_at = now(), updated_by = auth.uid() where page_key = p_key;
  perform public._audit('page_master', p_key, jsonb_build_object('enabled', coalesce(p_enabled, true)));
  return (select to_jsonb(x) from public.page_flags x where x.page_key = p_key);
end $$;

create or replace function public.admin_set_page_plan_access(p_key text, p_free boolean default null, p_premium boolean default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.page_flags;
begin
  perform public._require_admin();
  select * into f from public.page_flags where page_key = p_key;
  if not found then raise exception 'unknown page'; end if;
  if public._page_protected(p_key) and (p_free is false or p_premium is false) then
    raise exception 'This page cannot be switched off.';
  end if;
  update public.page_flags
     set enabled_free = coalesce(p_free, enabled_free), enabled_premium = coalesce(p_premium, enabled_premium),
         updated_at = now(), updated_by = auth.uid()
   where page_key = p_key;
  perform public._audit('page_plan', p_key, jsonb_build_object('free', p_free, 'premium', p_premium));
  return (select to_jsonb(x) from public.page_flags x where x.page_key = p_key);
end $$;

create or replace function public.admin_set_user_page(p_user uuid, p_key text, p_enabled boolean default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.page_flags;
begin
  perform public._require_admin();
  if not exists (select 1 from public.profiles where id = p_user) then raise exception 'unknown user'; end if;
  select * into f from public.page_flags where page_key = p_key;
  if not found then raise exception 'unknown page'; end if;
  if public._page_protected(p_key) then raise exception 'This page cannot be switched off.'; end if;
  if p_enabled is null then
    delete from public.user_page_overrides where user_id = p_user and page_key = p_key;
  else
    insert into public.user_page_overrides(user_id, page_key, enabled) values (p_user, p_key, p_enabled)
    on conflict (user_id, page_key) do update set enabled = excluded.enabled, updated_at = now();
  end if;
  perform public._audit('page_user', p_key, jsonb_build_object('user', p_user, 'enabled', p_enabled));
  return public.admin_get_user_pages(p_user);
end $$;

create or replace function public.admin_reset_user_pages(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  delete from public.user_page_overrides where user_id = p_user;
  perform public._audit('page_user_reset', 'all', jsonb_build_object('user', p_user));
  return public.admin_get_user_pages(p_user);
end $$;

create or replace function public.admin_list_pages() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  return coalesce((select jsonb_agg(jsonb_build_object(
            'page_key', f.page_key, 'label', f.label, 'kind', f.kind, 'enabled', f.enabled, 'locked', f.locked,
            'protected', public._page_protected(f.page_key),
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
            'global_enabled', f.enabled, 'plan', v_plan,
            'plan_enabled', f.enabled and case when v_plan = 'premium' then f.enabled_premium else f.enabled_free end,
            'override', (select o.enabled from public.user_page_overrides o where o.user_id = p_user and o.page_key = f.page_key),
            'effective', public._page_enabled(p_user, f.page_key))
          order by f.sort_order, f.page_key) from public.page_flags f where f.page_key <> 'settings'), '[]'::jsonb);
end $$;

-- ====================================================================== privileges
revoke all on function public._audit(text, text, jsonb) from public, anon, authenticated;
revoke all on function public.admin_list_control_audit(integer) from public, anon, authenticated;
revoke all on function public._page_protected(text) from public, anon, authenticated;
revoke all on function public._guard_protected_page() from public, anon, authenticated;
revoke all on function public._guard_protected_override() from public, anon, authenticated;

grant execute on function public.admin_list_control_audit(integer) to authenticated;
-- The underscore helpers stay ungranted. Redefined functions (_page_enabled, admin_set_*, admin_list_*, admin_get_user_pages)
-- keep the grants they already had (create or replace preserves ACLs).
