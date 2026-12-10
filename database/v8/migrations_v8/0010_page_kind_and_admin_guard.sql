-- MetaZone V8 clean migration list. New file: only what stays of 0012.
-- Built from old migration 0012 (the parts that stay). Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- page_flags.kind: only 'page' exists now (the 'addon' kind was removed with the old add-on system); the column stays because 0015 / 0016 read it.
alter table public.page_flags
  add column if not exists kind text not null default 'page' check (kind in ('page'));

-- Admin test for Storage policies (the ai-providers bucket, 0021 / 0022 use it). Name kept on purpose: live policies refer to it.
create or replace function public.mz_addon_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select auth.uid() is not null and exists (select 1 from public.admin_users a where a.user_id = auth.uid()) $$;
revoke all on function public.mz_addon_admin() from public, anon, authenticated;
grant execute on function public.mz_addon_admin() to authenticated;
