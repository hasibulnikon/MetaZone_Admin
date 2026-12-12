-- MetaZone V8 Part 9: Addon Tools "Delete tool" (R5, decision D8). NEW file: works on the live database (plain additive migration, re-runnable)
-- and is entry 0038 of the clean list. Needs the Addon Tools migrations (old 0032 / 0033, new 0022 / 0023) first.
--
-- WHAT IT DOES
--   1. Replaces the releases guard trigger function: DELETE is refused exactly as before, EXCEPT inside admin_addon_tools_delete_tool(), which sets
--      the transaction-local setting mz.addon_tools_delete = <tool id>. A row is deletable only when that setting equals the row's own tool id.
--      The UPDATE rules are copied unchanged from 0033 (identity columns never change).
--   2. Adds admin_addon_tools_delete_tool(p_tool_id, p_confirm) -> jsonb {ok, tool_id, releases, paths[]}: admin only, typed id must equal the tool id,
--      same per-tool advisory lock as the other writers, one transaction. Deletes user overrides, releases and the catalog row; keeps the audit log
--      (append-only) and writes one 'tool_deleted' row. It does NOT touch Storage: the Admin page removes the returned paths with the admin's own session.
--   Checked while writing: the audit table has NO foreign key to the catalog (tool_id is plain text), so nothing to change there. page_flags keys
--   are [a-z0-9_] only and tool ids contain '-', so no page_flags / user_page_overrides row can belong to a tool. Icons live inside the signed ZIP
--   (no separate Storage object), so the only Storage objects of a tool are its releases' storage_path files.
begin;

do $$ begin
  if to_regclass('public.addon_tools_catalog') is null or to_regclass('public.addon_tools_releases') is null
     or to_regprocedure('public._addon_tools_audit(text,text,text,jsonb)') is null then
    raise exception 'Addon Tools tables are missing: run the Addon Tools migrations first';
  end if;
end $$;

create or replace function public._addon_tools_releases_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    -- only the delete-tool function sets this (transaction-local) to the id of the tool being deleted
    if coalesce(current_setting('mz.addon_tools_delete', true), '') = old.tool_id then
      return old;
    end if;
    raise exception 'Addon Tools releases are permanent and cannot be deleted';
  end if;
  if (new.release_id, new.tool_id, new.version, new.seq, new.zip_sha256, new.zip_size, new.storage_path, new.key_id, new.release_json,
      new.release_sig, new.min_app_version, new.permissions, new.file_count, new.notes, new.created_at, new.created_by,
      new.category, new.tags, new.icon)
     is distinct from
     (old.release_id, old.tool_id, old.version, old.seq, old.zip_sha256, old.zip_size, old.storage_path, old.key_id, old.release_json,
      old.release_sig, old.min_app_version, old.permissions, old.file_count, old.notes, old.created_at, old.created_by,
      old.category, old.tags, old.icon) then
    raise exception 'a published Addon Tools release cannot be changed: publish a new version instead';
  end if;
  return new;
end $$;

create or replace function public.admin_addon_tools_delete_tool(p_tool_id text, p_confirm text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare c public.addon_tools_catalog; v_paths jsonb; v_n integer; v_users integer;
begin
  perform public._require_admin();
  if p_tool_id is null or p_tool_id !~ '^[a-z][a-z0-9-]{2,39}$' then raise exception 'unknown tool'; end if;
  if p_confirm is distinct from p_tool_id then raise exception 'confirmation does not match: type the tool id exactly'; end if;
  perform pg_advisory_xact_lock(hashtext('mz_addon_tools:' || p_tool_id));
  select * into c from public.addon_tools_catalog where tool_id = p_tool_id for update;
  if not found then raise exception 'unknown tool'; end if;

  -- 1. Storage paths of every release (revoked ones too)
  select coalesce(jsonb_agg(r.storage_path order by r.seq), '[]'::jsonb), count(*) into v_paths, v_n
    from public.addon_tools_releases r where r.tool_id = p_tool_id;

  -- 2. rows. The catalog points at releases and releases at the catalog: unhook first (published needs a current release, so unpublish too).
  perform set_config('mz.addon_tools_delete', p_tool_id, true);
  update public.addon_tools_catalog
     set published = false, current_release_id = null, previous_release_id = null,
         rollback_from_release_id = null, rollback_reason = null, rollback_at = null, rollback_by = null
   where tool_id = p_tool_id;
  delete from public.addon_tools_user_access where tool_id = p_tool_id;
  get diagnostics v_users = row_count;
  delete from public.addon_tools_releases where tool_id = p_tool_id;
  delete from public.addon_tools_catalog where tool_id = p_tool_id;
  perform set_config('mz.addon_tools_delete', '', true);

  -- 4. audit (kept forever; no foreign key to the catalog)
  perform public._addon_tools_audit('tool_deleted', p_tool_id, null,
    jsonb_build_object('name', c.name, 'releases', v_n, 'user_overrides', v_users, 'was_published', c.published, 'was_enabled', c.enabled,
                       'files', jsonb_array_length(v_paths)));
  return jsonb_build_object('ok', true, 'tool_id', p_tool_id, 'releases', v_n, 'paths', v_paths);
end $$;

revoke all on function public.admin_addon_tools_delete_tool(text, text) from public, anon, authenticated;
grant execute on function public.admin_addon_tools_delete_tool(text, text) to authenticated;      -- refuses non-admins inside (_require_admin)
-- the guard function stays internal (as in 0022)
revoke all on function public._addon_tools_releases_guard() from public, anon, authenticated;

commit;
