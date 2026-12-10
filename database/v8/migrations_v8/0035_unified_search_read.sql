-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0045. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0045 (v1.0.1, Unified Search Part 11): USER READ RPCs for the central library. Run AFTER 0044 (needs 0039, 0042, 0043, 0044).
-- Forward-only, idempotent (create or replace), ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/. Migrations 0001-0044 are untouched.
--
-- WHAT THIS IS. The READ interface the app's Python bridge (backend/tracker/unified/library.py) calls with the signed-in user's own session. It changes NO table,
-- creates NO table and writes NOTHING. Three user RPCs; every one starts with `uid := public._unified_require_access();` (0044: not signed in -> 'not authenticated',
-- not allowed -> 'unified search access required', both 42501). A user without the permission therefore gets an error, never data, whatever the app does.
--
--   unified_library_info()                      {library_version, page_size, total, categories{photos,vectors,videos}, contributors}   (cheap: the app polls it for the version)
--   unified_library_query(p_query jsonb)        one page of the library + total (+ optional category counts). p_query keys, all optional:
--        category    'photos' | 'vectors' | 'videos'                  (absent / 'all' = every visible category; 'other' is never returned)
--        period      'week' (7 days) | 'month' (30) | 'year' (365) | 'all'     by the asset's created_at; undated assets appear only under 'all'
--        creator_id  5-12 digits                                       keyword  text (<= 200 chars, full text on `search`, 'simple' config, websearch syntax, AND of terms)
--        ai          true | false                                      min_downloads / max_downloads  numbers 0..1000000000 (min <= max)
--        sort        relevant (default) | downloads_desc | downloads_asc | newest | oldest | title_asc | title_desc | shuffle
--        seed        text <= 40 (shuffle only; the same seed gives the same order)
--        limit       1-60 (default 60)       offset  0-100000       counts  true = also return category_counts (the other filters apply, the category filter does not)
--      Unknown keys are ignored; a wrong type or value raises 22023 (the app validates first, the server is the authority).
--      -> {library_version, total, limit, offset, sort, rows[], category_counts?}.  A row: {asset_id, creator_id, creator_name, title, category, content_type, downloads,
--         created_at, ai, thumb_url, details_url, keywords[]}.  NO uploader identity exists in this model.
--   unified_library_contributors(p_search, p_limit)   typeahead: visible contributors (name or id contains the text; escape handled) -> [{creator_id, name, asset_count}]
--
-- VISIBILITY (one place: _unified_library_filtered): only assets of an ACTIVE dataset (unified_assets.dataset_id -> unified_datasets.status = 'active'), of an ENABLED
-- profile, and never category 'other'. Candidate and archived datasets have no asset rows (0042), a disabled contributor disappears (Part 13 sets the flag).
-- RELEVANCE: ts_rank_cd(search, query) in the ORDER BY of unified_library_query (the only place to tune it); ties and 'relevant' without a keyword fall back to downloads, then asset_id.
-- Every sort ends with asset_id, so paging is stable. 'shuffle' orders by md5(asset_id || seed).
-- library_version is read BEFORE the rows in the same call: if the library changes in between, the app sees a version that is older than the rows and simply refetches later (safe direction).
--
-- SECURITY. security definer, fixed search_path, the internal filter is revoked from everybody, only the three user functions are granted to `authenticated`.
-- No function takes a user id. Titles / keywords / URLs are returned as stored (they were validated at import); the app still escapes titles and allow-lists URLs on output.
--
-- NOT VERIFIED (nothing was run; all for T2): that this file parses; websearch_to_tsquery with an empty / stop-word-only keyword (an empty query matches nothing); the ORDER BY with
-- several CASE keys; the jsonb type checks; performance with 5000 items x many contributors (indexes of 0039: gin(search), (category, created_at), downloads, creator_id);
-- the privilege audit (only the 3 intended grants).

begin;

do $$ begin
  if to_regprocedure('public._unified_require_access()') is null
     or to_regprocedure('public._unified_library_version()') is null
     or to_regclass('public.unified_assets') is null
     or to_regclass('public.unified_datasets') is null
     or to_regclass('public.unified_profiles') is null then
    raise exception '0045 needs 0039, 0042 and 0044 (Unified Search access control): run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== A. the visibility + filter rule (internal, no grants, NO access check: callers check first)
-- NULL parameter = no such filter. p_days NULL = every date (undated assets included); otherwise created_at must be inside the window (undated excluded).
create or replace function public._unified_library_filtered(
  p_category text, p_days integer, p_creator text, p_keyword text, p_ai boolean, p_min bigint, p_max bigint)
returns setof public.unified_assets
language sql stable security definer set search_path = public, pg_temp as $$
  select a.*
    from public.unified_assets a
    join public.unified_profiles p on p.creator_id = a.creator_id and p.enabled
   where a.category <> 'other'
     and exists (select 1 from public.unified_datasets d where d.id = a.dataset_id and d.status = 'active')
     and (p_category is null or a.category = p_category)
     and (p_creator  is null or a.creator_id = p_creator)
     and (p_ai       is null or a.ai = p_ai)
     and (p_min      is null or a.downloads >= p_min)
     and (p_max      is null or a.downloads <= p_max)
     and (p_days     is null or a.created_at >= ((now() at time zone 'utc')::date - p_days))
     and (p_keyword  is null or a.search @@ websearch_to_tsquery('simple', p_keyword))
$$;

-- ====================================================================== B. info (version + totals)
create or replace function public.unified_library_info() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public._unified_require_access(); v_ver bigint; v_cats jsonb; v_total bigint; v_contrib integer;
begin
  v_ver := public._unified_library_version();
  select coalesce(jsonb_object_agg(c.category, c.n), '{}'::jsonb), coalesce(sum(c.n), 0)::bigint
    into v_cats, v_total
    from (select f.category, count(*) as n from public._unified_library_filtered(null, null, null, null, null, null, null) f group by f.category) c;
  select count(distinct f.creator_id)::integer into v_contrib from public._unified_library_filtered(null, null, null, null, null, null, null) f;
  return jsonb_build_object('library_version', v_ver, 'page_size', 60, 'total', v_total,
    'categories', jsonb_build_object('photos', coalesce((v_cats ->> 'photos')::bigint, 0), 'vectors', coalesce((v_cats ->> 'vectors')::bigint, 0),
                                     'videos', coalesce((v_cats ->> 'videos')::bigint, 0)),
    'contributors', v_contrib);
end $$;

-- ====================================================================== C. one page
create or replace function public.unified_library_query(p_query jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public._unified_require_access();
  q jsonb := coalesce(p_query, '{}'::jsonb);
  v_cat text; v_period text; v_days integer; v_creator text; v_kw text; v_ai boolean; v_min bigint; v_max bigint;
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

  select count(*) into v_total from public._unified_library_filtered(v_cat, v_days, v_creator, v_kw, v_ai, v_min, v_max);

  select coalesce(jsonb_agg(x.j order by x.rn), '[]'::jsonb) into v_rows
    from (select jsonb_build_object(
                   'asset_id', a.asset_id, 'creator_id', a.creator_id, 'creator_name', p.name, 'title', a.title, 'category', a.category,
                   'content_type', a.content_type, 'downloads', a.downloads, 'created_at', a.created_at, 'ai', a.ai,
                   'thumb_url', a.thumb_url, 'details_url', a.details_url, 'keywords', to_jsonb(a.keywords)) as j,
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
           order by rn limit v_lim offset v_off) x;

  if v_counts then
    select jsonb_build_object('photos', count(*) filter (where f.category = 'photos'), 'vectors', count(*) filter (where f.category = 'vectors'),
                              'videos', count(*) filter (where f.category = 'videos'))
      into v_cc
      from public._unified_library_filtered(null, v_days, v_creator, v_kw, v_ai, v_min, v_max) f;
  end if;

  return jsonb_build_object('library_version', v_ver, 'total', v_total, 'limit', v_lim, 'offset', v_off, 'sort', v_sort, 'rows', v_rows)
         || case when v_counts then jsonb_build_object('category_counts', v_cc) else '{}'::jsonb end;
end $$;

-- ====================================================================== D. contributor typeahead
create or replace function public.unified_library_contributors(p_search text default null, p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public._unified_require_access();
        v_lim integer := least(greatest(coalesce(p_limit, 20), 1), 50);
        v_q text := nullif(btrim(coalesce(p_search, '')), '');
begin
  if v_q is not null and char_length(v_q) > 100 then raise exception 'search too long' using errcode = '22023'; end if;
  if v_q is not null then v_q := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_'); end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('creator_id', c.creator_id, 'name', c.name, 'asset_count', c.n) order by lower(c.name), c.creator_id)
      from (select f.creator_id, p.name, count(*) as n
              from public._unified_library_filtered(null, null, null, null, null, null, null) f
              join public.unified_profiles p on p.creator_id = f.creator_id
             where v_q is null or p.creator_id like '%' || v_q || '%' escape '\' or p.name ilike '%' || v_q || '%' escape '\'
             group by f.creator_id, p.name
             order by lower(p.name), f.creator_id limit v_lim) c), '[]'::jsonb);
end $$;

-- ====================================================================== E. privileges: closed by default, then only the three user functions
revoke all on function
  public._unified_library_filtered(text, integer, text, text, boolean, bigint, bigint),
  public.unified_library_info(), public.unified_library_query(jsonb), public.unified_library_contributors(text, integer)
  from public, anon, authenticated;

grant execute on function
  public.unified_library_info(), public.unified_library_query(jsonb), public.unified_library_contributors(text, integer)
  to authenticated;               -- each starts with _unified_require_access(); the filter helper stays closed

commit;
