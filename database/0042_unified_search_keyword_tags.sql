-- 0042 (v1.0.2 Part 2): searched keywords of library assets. Run AFTER 0041 (needs 0029-0033). Additive, re-runnable, one transaction.
-- A KEYWORD Search Package only TAGS asset ids with the text that was searched. It never creates or changes assets, datasets or profiles.
--   * unified_asset_keywords  (asset_id, keyword): one row per asset and keyword; an asset keeps ALL its keywords. No foreign key to unified_assets on purpose:
--     approve / archive delete and re-insert assets, the tags must survive. Read it by JOINING on asset_id, so only assets now in the library show
--     (an id that enters the library later is already tagged).
--   * admin_unified_keyword_tag(package, apply)  admin only. apply = false: preview, writes nothing. apply = true: stores the tags and one import-history row.
--     Repeating it adds nothing.

begin;

do $$ begin
  if to_regclass('public.unified_datasets') is null or to_regprocedure('public._unified_validate_package(jsonb)') is null then
    raise exception '0042 stopped: run 0029-0033 first';
  end if;
end $$;

create table if not exists public.unified_asset_keywords (
  asset_id   text        not null check (asset_id ~ '^[0-9]{6,12}$'),
  keyword    text        not null check (char_length(keyword) between 1 and 200),   -- lower case, single spaces (the match key)
  label      text        not null check (char_length(label) between 1 and 200),     -- as first searched (for display)
  added_at   timestamptz not null default now(),
  added_by   uuid,
  import_id  bigint      references public.unified_uploads(id) on delete set null,
  primary key (asset_id, keyword)
);
create index if not exists unified_asset_keywords_keyword on public.unified_asset_keywords (keyword);
alter table public.unified_asset_keywords enable row level security;               -- no policy: closed
revoke all on table public.unified_asset_keywords from public, anon, authenticated;

create or replace function public.admin_unified_keyword_tag(p_payload jsonb, p_apply boolean default false) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s        public.unified_settings;
  v_res    jsonb;
  v_clean  jsonb;
  v_label  text;
  v_key    text;
  v_ids    text[];
  v_in     integer;
  v_have   integer;
  v_add    integer;
  v_log    bigint;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));
  select * into s from public._unified_settings();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_package');
  end if;
  if public._unified_compact_size(p_payload) > coalesce(s.max_package_bytes, 4194304) then
    return jsonb_build_object('ok', false, 'code', 'too_large', 'size', public._unified_compact_size(p_payload), 'limit', coalesce(s.max_package_bytes, 4194304));
  end if;
  v_res := public._unified_validate_package(p_payload);
  if (v_res ->> 'ok')::boolean is not true then
    return jsonb_build_object('ok', false, 'code', 'invalid_package', 'errors', v_res -> 'errors', 'error_count', v_res -> 'error_count');
  end if;
  v_clean := v_res -> 'clean';
  if (v_clean #>> '{search,kind}') is distinct from 'keyword' then
    return jsonb_build_object('ok', false, 'code', 'not_keyword_package', 'kind', v_clean #>> '{search,kind}');
  end if;
  v_label := btrim(regexp_replace(v_clean #>> '{search,query}', '\s+', ' ', 'g'));
  v_key   := lower(v_label);
  if coalesce(char_length(v_key), 0) not between 1 and 200 then
    return jsonb_build_object('ok', false, 'code', 'invalid_package');
  end if;

  select coalesce(array_agg(distinct e ->> 'asset_id'), '{}') into v_ids from jsonb_array_elements(v_clean -> 'items') e;
  if cardinality(v_ids) > coalesce(s.max_items, 5000) then
    return jsonb_build_object('ok', false, 'code', 'too_many_items', 'items', cardinality(v_ids), 'limit', coalesce(s.max_items, 5000));
  end if;
  select count(*) into v_in   from public.unified_assets a where a.asset_id = any (v_ids);
  select count(*) into v_have from public.unified_asset_keywords k where k.keyword = v_key and k.asset_id = any (v_ids);
  v_add := cardinality(v_ids) - v_have;

  if p_apply is true and v_add > 0 then
    insert into public.unified_uploads (user_id, source, kind, label, query, searched_at, item_count, status, app_version)
    values (auth.uid(), 'admin_import', 'keyword', left(v_clean #>> '{search,label}', 120), v_label,
            to_timestamp((v_clean #>> '{search,searched_at}')::double precision), cardinality(v_ids), 'imported', left(v_clean ->> 'app_version', 32))
    returning id into v_log;
    insert into public.unified_asset_keywords (asset_id, keyword, label, added_by, import_id)
    select x, v_key, v_label, auth.uid(), v_log from unnest(v_ids) x
    on conflict (asset_id, keyword) do nothing;
    perform public._unified_bump_library_version();
    perform public._audit('unified_keyword_tag', 'unified_upload:' || v_log,
      jsonb_build_object('keyword', v_key, 'items', cardinality(v_ids), 'added', v_add, 'in_library', v_in));
  end if;

  return jsonb_build_object('ok', true, 'classification', 'keyword', 'keyword', v_label, 'items', cardinality(v_ids), 'in_library', v_in,
    'already_tagged', v_have, 'added', v_add, 'can_import', v_add > 0, 'imported', p_apply is true and v_add > 0);
end $$;

revoke all on function public.admin_unified_keyword_tag(jsonb, boolean) from public, anon, authenticated;
grant execute on function public.admin_unified_keyword_tag(jsonb, boolean) to authenticated;   -- refuses non-admins inside

commit;
