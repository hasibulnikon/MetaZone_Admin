-- 0043 (v1.0.2 Part 3): read the library by SEARCHED keyword. Run AFTER 0042 (needs 0035, 0042). Re-runnable, one transaction. Replaces one function; no table change.
-- unified_library_query(p_query) as in 0035, plus:
--   in:   searched_keyword  text (<= 200 after trimming). EXACT match, case-insensitive, of a keyword the asset was tagged with (0042). Combines (AND) with every
--         other filter, including the free-text `keyword`, which still looks only at title + asset tags. Absent / empty = no filter.
--   out:  every row gets searched_keywords[] (labels, oldest tag first, at most 60); the answer echoes searched_keyword when the filter was applied
--         (the app uses the echo to tell that this migration is installed). total and category_counts follow the filter.
-- Access rule unchanged: _unified_require_access() first; visibility still comes only from _unified_library_filtered.

begin;

do $$ begin
  if to_regprocedure('public.unified_library_query(jsonb)') is null or to_regclass('public.unified_asset_keywords') is null then
    raise exception '0043 stopped: run 0035 and 0042 first';
  end if;
end $$;

create or replace function public.unified_library_query(p_query jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public._unified_require_access();
  q jsonb := coalesce(p_query, '{}'::jsonb);
  v_cat text; v_period text; v_days integer; v_creator text; v_kw text; v_sk text; v_ai boolean; v_min bigint; v_max bigint;
  v_sort text; v_seed text; v_lim integer; v_off integer; v_counts boolean := false;
  v_tsq tsquery; v_ver bigint; v_total bigint; v_rows jsonb; v_cc jsonb;
begin
  if jsonb_typeof(q) is distinct from 'object' then raise exception 'query must be an object' using errcode = '22023'; end if;

  if q ? 'category' and jsonb_typeof(q -> 'category') <> 'null' then
    if jsonb_typeof(q -> 'category') <> 'string' then raise exception 'invalid category' using errcode = '22023'; end if;
    v_cat := lower(btrim(q ->> 'category'));
    if v_cat in ('', 'all') then v_cat := null;
    elsif v_cat not in ('photos', 'vectors', 'videos') then raise exception 'invalid category' using errcode = '22023'; end if;
  end if;

  v_period := 'all';
  if q ? 'period' and jsonb_typeof(q -> 'period') <> 'null' then
    if jsonb_typeof(q -> 'period') <> 'string' then raise exception 'invalid period' using errcode = '22023'; end if;
    v_period := lower(btrim(q ->> 'period'));
  end if;
  if v_period not in ('week', 'month', 'year', 'all') then raise exception 'invalid period' using errcode = '22023'; end if;
  v_days := case v_period when 'week' then 7 when 'month' then 30 when 'year' then 365 else null end;

  if q ? 'creator_id' and jsonb_typeof(q -> 'creator_id') <> 'null' then
    if jsonb_typeof(q -> 'creator_id') <> 'string' or (q ->> 'creator_id') !~ '^[0-9]{5,12}$' then raise exception 'invalid creator_id' using errcode = '22023'; end if;
    v_creator := q ->> 'creator_id';
  end if;

  if q ? 'keyword' and jsonb_typeof(q -> 'keyword') <> 'null' then
    if jsonb_typeof(q -> 'keyword') <> 'string' then raise exception 'invalid keyword' using errcode = '22023'; end if;
    v_kw := nullif(btrim(q ->> 'keyword'), '');
    if v_kw is not null and char_length(v_kw) > 200 then raise exception 'keyword too long' using errcode = '22023'; end if;
  end if;

  if q ? 'searched_keyword' and jsonb_typeof(q -> 'searched_keyword') <> 'null' then
    if jsonb_typeof(q -> 'searched_keyword') <> 'string' then raise exception 'invalid searched_keyword' using errcode = '22023'; end if;
    v_sk := nullif(lower(btrim(regexp_replace(q ->> 'searched_keyword', '\s+', ' ', 'g'))), '');   -- the same match key as 0042
    if v_sk is not null and char_length(v_sk) > 200 then raise exception 'searched_keyword too long' using errcode = '22023'; end if;
  end if;

  if q ? 'ai' and jsonb_typeof(q -> 'ai') <> 'null' then
    if jsonb_typeof(q -> 'ai') <> 'boolean' then raise exception 'invalid ai filter' using errcode = '22023'; end if;
    v_ai := (q ->> 'ai')::boolean;
  end if;

  if q ? 'min_downloads' and jsonb_typeof(q -> 'min_downloads') <> 'null' then
    if jsonb_typeof(q -> 'min_downloads') <> 'number' or (q ->> 'min_downloads')::numeric not between 0 and 1000000000 then raise exception 'invalid min_downloads' using errcode = '22023'; end if;
    v_min := floor((q ->> 'min_downloads')::numeric)::bigint;
  end if;
  if q ? 'max_downloads' and jsonb_typeof(q -> 'max_downloads') <> 'null' then
    if jsonb_typeof(q -> 'max_downloads') <> 'number' or (q ->> 'max_downloads')::numeric not between 0 and 1000000000 then raise exception 'invalid max_downloads' using errcode = '22023'; end if;
    v_max := floor((q ->> 'max_downloads')::numeric)::bigint;
  end if;
  if v_min is not null and v_max is not null and v_min > v_max then raise exception 'min_downloads is above max_downloads' using errcode = '22023'; end if;

  v_sort := 'relevant';
  if q ? 'sort' and jsonb_typeof(q -> 'sort') <> 'null' then
    if jsonb_typeof(q -> 'sort') <> 'string' then raise exception 'invalid sort' using errcode = '22023'; end if;
    v_sort := lower(btrim(q ->> 'sort'));
  end if;
  if v_sort not in ('relevant', 'downloads_desc', 'downloads_asc', 'newest', 'oldest', 'title_asc', 'title_desc', 'shuffle') then raise exception 'invalid sort' using errcode = '22023'; end if;

  v_seed := '';
  if q ? 'seed' and jsonb_typeof(q -> 'seed') <> 'null' then
    if jsonb_typeof(q -> 'seed') <> 'string' or char_length(q ->> 'seed') > 40 then raise exception 'invalid seed' using errcode = '22023'; end if;
    v_seed := q ->> 'seed';
  end if;

  v_lim := 60;
  if q ? 'limit' and jsonb_typeof(q -> 'limit') <> 'null' then
    if jsonb_typeof(q -> 'limit') <> 'number' or (q ->> 'limit')::numeric not between 1 and 60 then raise exception 'limit must be 1-60' using errcode = '22023'; end if;
    v_lim := floor((q ->> 'limit')::numeric)::integer;
  end if;
  v_off := 0;
  if q ? 'offset' and jsonb_typeof(q -> 'offset') <> 'null' then
    if jsonb_typeof(q -> 'offset') <> 'number' or (q ->> 'offset')::numeric not between 0 and 100000 then raise exception 'offset must be 0-100000' using errcode = '22023'; end if;
    v_off := floor((q ->> 'offset')::numeric)::integer;
  end if;
  if q ? 'counts' and jsonb_typeof(q -> 'counts') = 'boolean' then v_counts := (q ->> 'counts')::boolean; end if;

  if v_kw is not null then v_tsq := websearch_to_tsquery('simple', v_kw); end if;
  v_ver := public._unified_library_version();          -- BEFORE the rows (see the header)

  select count(*) into v_total from public._unified_library_filtered(v_cat, v_days, v_creator, v_kw, v_ai, v_min, v_max) f
   where (v_sk is null or exists (select 1 from public.unified_asset_keywords k where k.asset_id = f.asset_id and k.keyword = v_sk));

  select coalesce(jsonb_agg(x.j || jsonb_build_object('searched_keywords', to_jsonb(array(
           select k.label from public.unified_asset_keywords k where k.asset_id = x.asset_id order by k.added_at, k.keyword limit 60)))
         order by x.rn), '[]'::jsonb) into v_rows
    from (select jsonb_build_object(
                   'asset_id', a.asset_id, 'creator_id', a.creator_id, 'creator_name', p.name, 'title', a.title, 'category', a.category,
                   'content_type', a.content_type, 'downloads', a.downloads, 'created_at', a.created_at, 'ai', a.ai,
                   'thumb_url', a.thumb_url, 'details_url', a.details_url, 'keywords', to_jsonb(a.keywords)) as j,
                 a.asset_id,
                 row_number() over (order by
                   case when v_sort = 'relevant' and v_tsq is not null then ts_rank_cd(a.search, v_tsq) end desc nulls last,
                   case when v_sort in ('relevant', 'downloads_desc') then a.downloads end desc nulls last,
                   case when v_sort = 'downloads_asc' then a.downloads end asc nulls last,
                   case when v_sort = 'newest' then a.created_at end desc nulls last,
                   case when v_sort = 'oldest' then a.created_at end asc nulls last,
                   case when v_sort = 'title_asc'  then lower(a.title) end asc nulls last,
                   case when v_sort = 'title_desc' then lower(a.title) end desc nulls last,
                   case when v_sort = 'shuffle' then md5(a.asset_id || v_seed) end asc,
                   a.asset_id) as rn
            from public._unified_library_filtered(v_cat, v_days, v_creator, v_kw, v_ai, v_min, v_max) a
            join public.unified_profiles p on p.creator_id = a.creator_id
           where (v_sk is null or exists (select 1 from public.unified_asset_keywords k where k.asset_id = a.asset_id and k.keyword = v_sk))
           order by rn limit v_lim offset v_off) x;

  if v_counts then
    select jsonb_build_object('photos', count(*) filter (where f.category = 'photos'), 'vectors', count(*) filter (where f.category = 'vectors'),
                              'videos', count(*) filter (where f.category = 'videos'))
      into v_cc
      from public._unified_library_filtered(null, v_days, v_creator, v_kw, v_ai, v_min, v_max) f
     where (v_sk is null or exists (select 1 from public.unified_asset_keywords k where k.asset_id = f.asset_id and k.keyword = v_sk));
  end if;

  return jsonb_build_object('library_version', v_ver, 'total', v_total, 'limit', v_lim, 'offset', v_off, 'sort', v_sort, 'rows', v_rows)
         || case when v_sk is not null then jsonb_build_object('searched_keyword', v_sk) else '{}'::jsonb end
         || case when v_counts then jsonb_build_object('category_counts', v_cc) else '{}'::jsonb end;
end $$;

revoke all on function public.unified_library_query(jsonb) from public, anon, authenticated;
grant execute on function public.unified_library_query(jsonb) to authenticated;   -- starts with _unified_require_access()

commit;
