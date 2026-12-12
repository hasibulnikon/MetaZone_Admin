-- 0045 (v1.0.2 Part 8): "was this tool DELETED from the catalog?" for the app. Run AFTER 0044 (needs the Addon Tools migrations 0022 / 0038). Re-runnable
-- (create or replace), one transaction, ONE new function, no table / column / policy change.
--
--   addon_tools_deleted_ids(p_tool_ids text[]) returns jsonb  ->  {ok:true, checked:N, deleted:[ids]}
--
-- WHY. addon_tools_catalog() lists only the tools THIS account may use, so a tool the administrator deleted and a tool this account merely lost access to look the
-- same to the app (both are absent). The app must never delete a local tool on "absent". This function answers the narrow question for the ids the caller has
-- installed: `deleted` = the ids that have NO catalog row at all (admin_addon_tools_delete_tool removes the row). A tool that still exists (unpublished, disabled,
-- access removed, any plan) is NOT in `deleted`.
--   * signed-in users only (_require_user), same as addon_tools_catalog. At most 50 ids; ids that are not well-formed are ignored; NULL / empty = nothing.
--   * It reveals only "no such tool" for ids the caller names (the app asks only about tools installed on that PC); it never returns names, releases or paths.
begin;

do $$ begin
  if to_regclass('public.addon_tools_catalog') is null then
    raise exception 'Addon Tools tables are missing: run the Addon Tools migrations first';
  end if;
end $$;

create or replace function public.addon_tools_deleted_ids(p_tool_ids text[]) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public._require_user(); ids text[]; n integer;
begin
  select coalesce(array_agg(distinct x), '{}') into ids from unnest(coalesce(p_tool_ids, '{}'::text[])) as x where x ~ '^[a-z][a-z0-9-]{2,39}$';
  n := coalesce(array_length(ids, 1), 0);
  if n > 50 then return jsonb_build_object('ok', false, 'code', 'too_many_ids', 'limit', 50); end if;
  return jsonb_build_object('ok', true, 'checked', n,
    'deleted', coalesce((select jsonb_agg(i order by i) from unnest(ids) as i
                          where not exists (select 1 from public.addon_tools_catalog c where c.tool_id = i)), '[]'::jsonb));
end $$;

revoke all on function public.addon_tools_deleted_ids(text[]) from public, anon, authenticated;
grant execute on function public.addon_tools_deleted_ids(text[]) to authenticated;      -- needs a signed-in user (_require_user inside)

commit;
