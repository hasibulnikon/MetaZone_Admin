-- V8 Part 29 (D23): "Update tool" = make current + optional force-update floor, in one transaction. Re-runnable.
create or replace function public.admin_addon_tools_publish_update(p_tool_id text, p_version text, p_require_update boolean default true, p_expected_revision bigint default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare cur text; res jsonb;
begin
  perform public._require_admin();
  select r.version into cur from public.addon_tools_catalog c join public.addon_tools_releases r on r.release_id = c.current_release_id
   where c.tool_id = p_tool_id for update of c;
  if cur is not null and public._addon_tools_ver(p_version) < public._addon_tools_ver(cur) then
    raise exception 'version % is lower than the current release (%): use the rollback action', p_version, cur;
  end if;
  res := public.admin_addon_tools_set_current_release(p_tool_id, p_version, null, p_expected_revision);
  if coalesce(p_require_update, true) then
    res := public.admin_addon_tools_set_force_update(p_tool_id, p_version, 'New version available', null);
  end if;
  return res;
end $$;
revoke all on function public.admin_addon_tools_publish_update(text, text, boolean, bigint) from public, anon, authenticated;
grant execute on function public.admin_addon_tools_publish_update(text, text, boolean, bigint) to authenticated;
