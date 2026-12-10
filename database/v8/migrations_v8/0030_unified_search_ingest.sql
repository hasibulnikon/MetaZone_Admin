-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0040. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0040 (v1.0.1, Unified Search Part 6): SERVER INGEST. Run AFTER 0039 (needs 0001 + 0039).
-- Forward-only, idempotent, ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/.
--
-- THIS FILE WAS BUILT IN TWO STEPS. Part 6A = sections A-C (upload configuration + the SQL package validator, unchanged by 6B).
-- Part 6B = sections D-F (indexes, two internal helpers, unified_submit_search) and the extended privileges block (G).
-- Part 6 is complete with this file. Part 7 creates migration 0041 (merge engine, auto-accept, Admin decisions); it does NOT edit this one.
--
-- CONTENT OF PART 6B
--   unified_submit_search(p_payload jsonb) returns jsonb   THE only user-facing upload RPC. security definer, fixed search_path, NO user-id argument
--                                                          (identity = auth.uid()), granted to `authenticated` only. Stores ONE valid package as `pending`. Nothing more:
--                                                          no merge into unified_profiles / unified_assets, no auto-accept, no Admin decision.
--   _unified_ingest_policy()                               INTERNAL. The numbers that are not Admin settings: the PROVISIONAL strike limit / window and the format ceilings.
--   _unified_record_strike(uuid, text)                     INTERNAL. One unified_rejections row. The reason is a short list of fixed codes, never payload text.
--   2 indexes: unified_uploads(user_id, received_at) for the rate limit; unified_rejections(user_id, at) WHERE cleared_at IS NULL for the strike block.
-- CHECK ORDER (each step returns at its first refusal; a refusal is a normal return, so a strike written by the same call is kept)
--   1 signed in ........ SQL error 'not authenticated' (project convention, same as unified_upload_config) ............ no strike
--   2 uploads ON ....... {ok:false, code:'upload_disabled'} (also when the settings row is missing: fail closed) ...... no strike
--   3 strike block ..... {ok:false, code:'blocked'}  N uncleared strikes within M hours keep blocking until an Admin clears them ... no strike
--   4 hourly rate ...... {ok:false, code:'rate_limit_hour', retry_after}   rolling 60 minutes, this user's rows of source 'app' ..... no strike
--   5 daily rate ....... {ok:false, code:'rate_limit_day', retry_after}    rolling 24 hours, same rows ......................... no strike
--   6 size / items ..... {ok:false, code:'too_large' | 'too_many_items'}   against the Admin limits (max_package_bytes, max_items);
--                        a STRIKE only when the package is also over the fixed format ceiling (4 MB / 5000 items: the app never builds that)
--   7 validation ....... {ok:false, code:'invalid_package', errors:[{code,path}, <= 10], error_count}   (Part 6A validator, called as is) ... STRIKE
--   8 duplicate ........ {ok:false, code:'duplicate'}  same user + same normalised content already stored ................. no strike
--   9 store ............ {ok:true, code:'stored', item_count}   one unified_uploads row, status 'pending'
--   any unexpected SQL error becomes {ok:false, code:'server_error'} (retryable): the error text is never returned, only the SQLSTATE goes to the server log.
-- DECISIONS (also in the 6B handoff)
--   * The stored `payload` is the validator's `clean` package (cleaned text, recomputed category, real count), not the raw input.
--   * payload_sha256 = sha256 (built-in sha256(), no extension) of the clean package WITHOUT exported_at and app_version, as jsonb text (jsonb text is canonical:
--     key order and spacing of the client do not matter). Those two fields change on every export of the same search, so they would defeat the duplicate check.
--   * A duplicate is logged as a small row with status 'duplicate' and NO payload (the permitted case of the Part 5 unique index): it counts toward the rate limit,
--     so a client that resends the same package in a loop is throttled instead of costing a full validation every time.
--   * Strikes: only invalid_package and over-ceiling size / items. Never for: signed out, uploads OFF, blocked, rate limited, over an Admin limit that is below the ceiling
--     (limits can be lowered while apps still hold the old numbers), duplicate, server_error.
--   * PROVISIONAL (the plan only says "N strikes in M hours" and "until the Admin clears it"): N = 10, M = 24, set ONLY in _unified_ingest_policy(). The block is sticky:
--     it holds while ANY 10 uncleared strikes lie within 24 hours of each other, so strikes do not age out; an Admin clears them by setting cleared_at / cleared_by.
--     (No Admin RPC for that exists yet: see the 6B handoff.)
--
-- CONTENT OF PART 6A
--   unified_upload_config()                      signed-in users: {enabled} and, only when uploads are ON, the limits + url_hosts the uploader needs.
--   _unified_validate_package(jsonb)             INTERNAL. The strict (server-mode) SQL twin of backend/tracker/unified/validator.py validate_package().
--   _unified_validate_package(jsonb, double precision)   same, with the clock (epoch seconds) given: only so the shared fixtures can run at their fixed `now`.
--   internal helpers: _unified_e, _unified_clean_text, _unified_text, _unified_date_ok, _unified_url_ok, _unified_compact_size
--   (6A itself had no table, no submit RPC, no upload insert, no rate limit, no strike and no duplicate handling: that is Part 6B, sections D-F.)
--
-- VALIDATOR CONTRACT. Input: the package as jsonb. Output (jsonb):
--   {"ok": bool, "errors": [{"code","path","message","fatal":true}, ...(at most 200)], "error_count": n, "clean": {...package...} | null}
-- Server mode = Python strict=True: nothing is repaired, EVERY error is fatal, `clean` is null unless there is no error at all. Error codes and the
-- order of the checks are those of validator.py / docs/UNIFIED_SEARCH_PACKAGE_SPEC.md section 6 (the codes a package can produce; bundle codes cannot
-- occur because a bundle fails with bad_format). Differences that PostgreSQL cannot avoid (see also the 6A handoff):
--   * File-level checks stay in Python (duplicate JSON keys, non-UTF-8, NaN / Infinity, nesting depth). jsonb has already merged duplicate keys.
--   * jsonb stores numbers as numeric: `12.0` stays "12.0" (refused like Python), but `1e2` is stored as 100 (Python would call it a float). The app
--     never emits exponent notation.
--   * Error paths of unknown keys are cut to 60 characters of key at every level (Python cuts only the top level).
--   * Python's str.lower() / strip() on non-ASCII text can differ from the database's locale in rare corner cases (e.g. content_type with U+212A).
-- ALLOW-LIST. Links are checked against unified_settings.url_hosts ONLY (via _unified_settings()), never merged with a built-in list. A host matches
-- itself and its sub-domains. If the settings row or the list is missing, NO link is accepted (fail closed: every link reports bad_url).
-- CATEGORY. Recomputed with _unified_category(content_type); a submitted `category` is never used (only its type is checked, like Python).
-- LIMITS. The validator uses the format caps of the spec (4 MB, 5000 items). The Admin-configurable max_package_bytes / max_items are Part 6B's job.

begin;

do $$ begin
  if to_regclass('public.unified_settings') is null
     or to_regprocedure('public._unified_settings()') is null
     or to_regprocedure('public._unified_category(text)') is null
     or to_regclass('public.unified_uploads') is null
     or to_regclass('public.unified_rejections') is null
     or to_regprocedure('public._require_user()') is null then
    raise exception '0040 needs 0039 (Unified Search foundation) and 0001: run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== A. small internal helpers (pure, immutable)
-- One error object. Messages are short and fixed per code (the codes are the contract, the words are not).
create or replace function public._unified_e(p_code text, p_path text) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.jsonb_build_object('code', p_code, 'path', p_path, 'fatal', true, 'message', case p_code
    when 'not_object'               then 'a package must be a JSON object'
    when 'bad_format'               then 'format must be metazone.search-package'
    when 'bad_version'              then 'version must be 1'
    when 'unknown_key'              then 'field is not part of the format'
    when 'missing_search'           then 'search block is required'
    when 'bad_search'               then 'search must be an object'
    when 'bad_kind'                 then 'kind must be profile, keyword or file'
    when 'missing_label'            then 'label is required'
    when 'missing_query'            then 'keyword and file searches need the text that was searched'
    when 'missing_creator_id'       then 'profile searches need the contributor id'
    when 'bad_creator_id'           then 'creator_id must be 5-12 digits (text)'
    when 'creator_id_not_allowed'   then 'only profile searches carry a creator_id'
    when 'label_prefix'             then 'profile labels must not start with Contributor '
    when 'bad_searched_at'          then 'searched_at must be epoch seconds between 2000-01-01 and tomorrow'
    when 'bad_exported_at'          then 'must look like 2026-12-03T10:15:00Z'
    when 'bad_app_version'          then 'must be a short version string'
    when 'missing_items'            then 'items is required'
    when 'items_not_list'           then 'items must be a list'
    when 'too_many_items'           then 'more than 5000 items'
    when 'no_items'                 then 'no valid items left in this package'
    when 'too_large'                then 'package is larger than 4194304 bytes'
    when 'item_not_object'          then 'item must be an object'
    when 'missing_asset_id'         then 'asset_id is required'
    when 'bad_asset_id'             then 'asset_id must be 6-12 digits (text)'
    when 'duplicate_asset'          then 'asset_id appears more than once in this package'
    when 'bad_item_creator_id'      then 'creator_id must be 5-12 digits (text)'
    when 'missing_item_creator_id'  then 'creator_id is required on every item'
    when 'bad_downloads'            then 'downloads must be a whole number'
    when 'downloads_range'          then 'downloads must be 0 .. 1000000000'
    when 'bad_type'                 then 'wrong type or characters that are not allowed'
    when 'string_too_long'          then 'text is longer than its limit'
    when 'too_many_keywords'        then 'more than 60 keywords'
    when 'keyword_too_long'         then 'keyword is longer than 60 characters'
    when 'bad_keyword'              then 'keyword must be text'
    when 'bad_date'                 then 'must be YYYY-MM-DD between 2000-01-01 and tomorrow'
    when 'bad_url'                  then 'must be an https link on an allowed host'
    when 'url_asset_mismatch'       then 'link does not point at this asset id'
    else 'invalid' end)
$$;

-- Python clean_text(): tab / newline / carriage return -> space; other control characters (category Cc), bidi marks, BOM, line / paragraph
-- separators removed; trimmed (Python's Unicode whitespace; the other Cc whitespace is already gone by then).
create or replace function public._unified_clean_text(p text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.regexp_replace(
           pg_catalog.regexp_replace(pg_catalog.translate(coalesce(p, ''), E'\t\n\r', '   '),
             '[\u0001-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff\u2028\u2029]', '', 'g'),
         '^[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+|[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+$', '', 'g')
$$;

-- Python _text(): optional text field. v = cleaned text or NULL (absent / null / empty / unusable); err = NULL | 'bad_type' | 'string_too_long'.
create or replace function public._unified_text(p_val jsonb, p_cap integer, p_lower boolean default false, out v text, out err text) returns record
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare t text;
begin
  if p_val is null or p_val = 'null'::jsonb then return; end if;
  if jsonb_typeof(p_val) <> 'string' then err := 'bad_type'; return; end if;
  t := public._unified_clean_text(p_val #>> '{}');
  if p_lower then t := lower(t); end if;
  if char_length(t) > p_cap then
    err := 'string_too_long';
    t := public._unified_clean_text(left(t, p_cap));
  end if;
  v := nullif(t, '');
end $$;

-- A real calendar date written YYYY-MM-DD (ASCII digits only; years 0001-9999 like Python's date). No range rule here.
create or replace function public._unified_date_ok(p text) returns boolean
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare y integer; m integer; d integer; dim integer;
begin
  if p is null or p !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return false; end if;
  y := substr(p, 1, 4)::integer; m := substr(p, 6, 2)::integer; d := substr(p, 9, 2)::integer;
  if y < 1 or m < 1 or m > 12 or d < 1 then return false; end if;
  dim := case when m = 2 then case when (y % 4 = 0 and y % 100 <> 0) or y % 400 = 0 then 29 else 28 end
              when m in (4, 6, 9, 11) then 30 else 31 end;
  return d <= dim;
end $$;

-- Python check_url(): https only, printable ASCII without spaces or backslash, <= 500 chars, no user-info, no port, host (lower-cased) equal to
-- or a sub-domain of an entry of p_hosts. p_hosts is the COMPLETE allow-list (empty / NULL = nothing is allowed).
create or replace function public._unified_url_ok(p text, p_hosts text[]) returns boolean
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare netloc text; host text; h text;
begin
  if p is null or p = '' or char_length(p) > 500 then return false; end if;
  if p !~ '^[\u0021-\u007e]+$' or position(chr(92) in p) > 0 or left(p, 8) <> 'https://' then return false; end if;
  netloc := substring(substr(p, 9) from '^[^/?#]*');
  if netloc is null or netloc = '' or netloc ~ '[@:]' then return false; end if;
  host := lower(netloc);
  if host !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$' then return false; end if;
  foreach h in array coalesce(p_hosts, '{}'::text[]) loop
    if h is not null and h <> '' and (host = h or right(host, char_length(h) + 1) = '.' || h) then return true; end if;
  end loop;
  return false;
end $$;

-- Size in bytes of the COMPACT JSON text (Python json.dumps(separators=(",", ":"), ensure_ascii=False), UTF-8). jsonb::text adds one space after
-- every "," and ":" that is outside a string; this removes exactly those. Part 6B can reuse it for its own size check.
create or replace function public._unified_compact_size(p jsonb) returns integer
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.octet_length(pg_catalog.regexp_replace(p::text, '("(?:[^"\\]|\\.)*")|([,:]) ', '\1\2', 'g'))
$$;

-- ====================================================================== B. the validator (strict / server mode)
create or replace function public._unified_validate_package(p_payload jsonb, p_now double precision) returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  v_n        integer := 0;                       -- number of errors found (all fatal)
  v_errs     jsonb[] := '{}';                    -- the first 200
  v_hosts    text[];
  v_today    date;
  v_k        text;
  v          jsonb;
  v_txt      text;
  v_t        text;
  v_e        text;
  v_ok       boolean;
  v_exported text;
  v_appv     text;
  v_items_raw jsonb;
  v_items_ok boolean := false;
  -- search block
  v_s        jsonb;
  v_search   jsonb := null;
  v_kind     text;
  v_label    text;
  v_scid     text;
  v_pname    text;
  v_query    text;
  v_at       numeric;
  -- items
  v_raw      jsonb;
  v_i        bigint;
  v_ip       text;
  v_aid      text;
  v_aid_ok   text;
  v_cid      text;
  v_dl       bigint;
  v_num      numeric;
  v_title    text;
  v_cname    text;
  v_ctype    text;
  v_created  text;
  v_d        date;
  v_ai       boolean;
  v_thumb    text;
  v_details  text;
  v_kws      text[];
  v_kw       jsonb;
  v_j        bigint;
  v_over     boolean;
  v_it       jsonb;
  v_items    jsonb[] := '{}';
  v_seen     text[]  := '{}';
  v_clean    jsonb;
begin
  -- the allow-list: the configured list only (fail closed when the settings row is missing)
  select coalesce(array_agg(lower(ltrim(h, '.'))), '{}'::text[]) into v_hosts from unnest((public._unified_settings()).url_hosts) h;
  v_today := (to_timestamp(p_now) at time zone 'UTC')::date;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('not_object', ''); end if;
    return jsonb_build_object('ok', false, 'errors', to_jsonb(v_errs), 'error_count', v_n, 'clean', null);
  end if;

  -- top-level keys
  for v_k in select jsonb_object_keys(p_payload) loop
    if v_k <> all (array['format', 'version', 'exported_at', 'app_version', 'search', 'items']) then
      v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('unknown_key', left(v_k, 60)); end if;
    end if;
  end loop;

  -- format / version
  v := nullif(p_payload -> 'format', 'null'::jsonb);
  if v is distinct from to_jsonb('metazone.search-package'::text) then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_format', 'format'); end if; end if;
  v := nullif(p_payload -> 'version', 'null'::jsonb);
  if v is null or jsonb_typeof(v) <> 'number' or v::text <> '1' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_version', 'version'); end if; end if;

  -- exported_at (optional): YYYY-MM-DDTHH:MM:SSZ and a real date / time (Python strptime: year >= 1, seconds 00-59)
  v := nullif(p_payload -> 'exported_at', 'null'::jsonb);
  if v is not null then
    v_ok := false;
    if jsonb_typeof(v) = 'string' then
      v_txt := v #>> '{}';
      if v_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' then
        v_ok := public._unified_date_ok(left(v_txt, 10));
        if v_ok then v_ok := substr(v_txt, 12, 2)::integer <= 23 and substr(v_txt, 15, 2)::integer <= 59 and substr(v_txt, 18, 2)::integer <= 59; end if;
      end if;
    end if;
    if v_ok then v_exported := v_txt; else v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_exported_at', 'exported_at'); end if; end if;
  end if;

  -- app_version (optional)
  v := nullif(p_payload -> 'app_version', 'null'::jsonb);
  if v is not null then
    if jsonb_typeof(v) = 'string' and (v #>> '{}') ~ '^[0-9A-Za-z._+-]{1,32}$' then v_appv := v #>> '{}';
    else v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_app_version', 'app_version'); end if; end if;
  end if;

  -- items list shape and size
  v_items_raw := nullif(p_payload -> 'items', 'null'::jsonb);
  if v_items_raw is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_items', 'items'); end if;
  elsif jsonb_typeof(v_items_raw) <> 'array' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('items_not_list', 'items'); end if;
  elsif jsonb_array_length(v_items_raw) > 5000 then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('too_many_items', 'items'); end if;
  else v_items_ok := true; end if;
  if v_items_ok and octet_length(p_payload::text) > 4194304 then       -- the exact (compact) size is only worked out when it could matter
    if public._unified_compact_size(p_payload) > 4194304 then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('too_large', ''); end if; v_items_ok := false; end if;
  end if;

  -- search block
  v_s := nullif(p_payload -> 'search', 'null'::jsonb);
  if v_s is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_search', 'search'); end if;
  elsif jsonb_typeof(v_s) <> 'object' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_search', 'search'); end if;
  else
    for v_k in select jsonb_object_keys(v_s) loop
      if v_k <> all (array['kind', 'label', 'creator_id', 'profile_name', 'query', 'searched_at', 'count']) then
        v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('unknown_key', 'search.' || left(v_k, 60)); end if;
      end if;
    end loop;
    v := nullif(v_s -> 'kind', 'null'::jsonb);
    if v is not null and jsonb_typeof(v) = 'string' and (v #>> '{}') in ('profile', 'keyword', 'file') then v_kind := v #>> '{}';
    else v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_kind', 'search.kind'); end if; end if;

    select * into v_label, v_e from public._unified_text(v_s -> 'label', 120);
    if v_e is not null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e(v_e, 'search.label'); end if; end if;
    if v_label is not null and v_kind = 'profile' and v_label ~ '^Contributor\s+(?=\S)' then
      v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('label_prefix', 'search.label'); end if;
      v_label := nullif(public._unified_clean_text(regexp_replace(v_label, '^Contributor\s+(?=\S)', '')), '');
    end if;
    if v_label is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_label', 'search.label'); end if; end if;

    v := nullif(v_s -> 'creator_id', 'null'::jsonb);
    if v_kind = 'profile' then
      if v is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_creator_id', 'search.creator_id'); end if;
      elsif jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^[0-9]{5,12}$' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_creator_id', 'search.creator_id'); end if;
      else v_scid := v #>> '{}'; end if;
    elsif v_kind is not null and v is not null then
      v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('creator_id_not_allowed', 'search.creator_id'); end if;
    end if;

    select * into v_pname, v_e from public._unified_text(v_s -> 'profile_name', 120);
    if v_e is not null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e(v_e, 'search.profile_name'); end if; end if;
    select * into v_query, v_e from public._unified_text(v_s -> 'query', 200);
    if v_e is not null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e(v_e, 'search.query'); end if; end if;
    if v_kind in ('keyword', 'file') and v_query is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_query', 'search.query'); end if; end if;

    v := nullif(v_s -> 'searched_at', 'null'::jsonb);
    v_ok := false;
    if v is not null and jsonb_typeof(v) = 'number' and v::text ~ '^-?[0-9]+$' then
      v_at := (v #>> '{}')::numeric;
      v_ok := v_at >= 946684800 and v_at <= p_now + 86400;
    end if;
    if not v_ok then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_searched_at', 'search.searched_at'); end if; v_at := null; end if;

    v := nullif(v_s -> 'count', 'null'::jsonb);
    if v is not null and (jsonb_typeof(v) <> 'number' or v::text !~ '^[0-9]+$') then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', 'search.count'); end if; end if;

    v_search := jsonb_strip_nulls(jsonb_build_object('kind', v_kind, 'label', v_label, 'creator_id', v_scid,
                                                     'profile_name', v_pname, 'query', v_query, 'searched_at', v_at));
  end if;

  -- items
  if v_items_ok then
    for v_raw, v_i in select e.value, e.ordinality from jsonb_array_elements(v_items_raw) with ordinality as e loop
      v_ip := 'items[' || (v_i - 1) || ']';
      if jsonb_typeof(v_raw) <> 'object' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('item_not_object', v_ip); end if; continue; end if;
      for v_k in select jsonb_object_keys(v_raw) loop
        if v_k <> all (array['asset_id', 'title', 'creator_id', 'creator_name', 'downloads', 'content_type', 'category',
                             'created_at', 'ai', 'thumb_url', 'details_url', 'keywords']) then
          v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('unknown_key', v_ip || '.' || left(v_k, 60)); end if;
        end if;
      end loop;
      v_ok := true; v_aid := null; v_cid := null;

      v := nullif(v_raw -> 'asset_id', 'null'::jsonb);
      if v is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_asset_id', v_ip || '.asset_id'); end if; v_ok := false;
      elsif jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^[0-9]{6,12}$' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_asset_id', v_ip || '.asset_id'); end if; v_ok := false;
      else v_aid := v #>> '{}'; end if;

      v := nullif(v_raw -> 'creator_id', 'null'::jsonb);
      if v is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('missing_item_creator_id', v_ip || '.creator_id'); end if; v_ok := false;
      elsif jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^[0-9]{5,12}$' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_item_creator_id', v_ip || '.creator_id'); end if; v_ok := false;
      else v_cid := v #>> '{}'; end if;

      v := nullif(v_raw -> 'downloads', 'null'::jsonb);
      v_dl := 0;
      if v is not null then
        if jsonb_typeof(v) <> 'number' or v::text !~ '^-?[0-9]+$' then
          v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_downloads', v_ip || '.downloads'); end if; v_ok := false;
        else
          v_num := (v #>> '{}')::numeric;
          if v_num < 0 or v_num > 1000000000 then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('downloads_range', v_ip || '.downloads'); end if; v_ok := false;
          else v_dl := v_num::bigint; end if;
        end if;
      end if;

      select * into v_t, v_e from public._unified_text(v_raw -> 'title', 300);
      if v_e is not null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e(v_e, v_ip || '.title'); end if; end if;
      v_title := coalesce(v_t, '');
      select * into v_cname, v_e from public._unified_text(v_raw -> 'creator_name', 120);
      if v_e is not null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e(v_e, v_ip || '.creator_name'); end if; end if;
      select * into v_ctype, v_e from public._unified_text(v_raw -> 'content_type', 60, true);
      if v_e is not null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e(v_e, v_ip || '.content_type'); end if; end if;
      if v_ctype is not null and v_ctype !~ '^[a-z0-9+./_-]+$' then
        v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', v_ip || '.content_type'); end if;
        v_ctype := null;
      end if;

      v := nullif(v_raw -> 'category', 'null'::jsonb);              -- ignored and recomputed; only its type is checked (like Python)
      if v is not null and jsonb_typeof(v) <> 'string' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', v_ip || '.category'); end if; end if;

      v := nullif(v_raw -> 'created_at', 'null'::jsonb);
      v_created := null;
      if v is not null then
        v_txt := null;
        if jsonb_typeof(v) = 'string' and public._unified_date_ok(v #>> '{}') then
          v_d := (v #>> '{}')::date;
          if v_d >= date '2000-01-01' and v_d <= v_today + 1 then v_txt := v #>> '{}'; end if;
        end if;
        if v_txt is null then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_date', v_ip || '.created_at'); end if; else v_created := v_txt; end if;
      end if;

      v := nullif(v_raw -> 'ai', 'null'::jsonb);
      v_ai := false;
      if v is not null then
        if jsonb_typeof(v) <> 'boolean' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', v_ip || '.ai'); end if; else v_ai := (v #>> '{}')::boolean; end if;
      end if;

      v_aid_ok := case when v_ok then v_aid end;                    -- Python passes the asset id to the link check only while the item is still valid
      v := nullif(v_raw -> 'thumb_url', 'null'::jsonb);
      v_thumb := null;
      if v is not null and v <> '""'::jsonb then
        if jsonb_typeof(v) <> 'string' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', v_ip || '.thumb_url'); end if;
        elsif not public._unified_url_ok(v #>> '{}', v_hosts) then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_url', v_ip || '.thumb_url'); end if;
        else v_thumb := v #>> '{}'; end if;
      end if;
      v := nullif(v_raw -> 'details_url', 'null'::jsonb);
      v_details := null;
      if v is not null and v <> '""'::jsonb then
        if jsonb_typeof(v) <> 'string' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', v_ip || '.details_url'); end if;
        elsif not public._unified_url_ok(v #>> '{}', v_hosts) then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_url', v_ip || '.details_url'); end if;
        elsif v_aid_ok is not null and (v #>> '{}') !~ ('(?<![0-9])' || v_aid_ok || '(?![0-9])') then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('url_asset_mismatch', v_ip || '.details_url'); end if;
        else v_details := v #>> '{}'; end if;
      end if;

      v := nullif(v_raw -> 'keywords', 'null'::jsonb);
      v_kws := '{}'; v_over := false;
      if v is not null then
        if jsonb_typeof(v) <> 'array' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_type', v_ip || '.keywords'); end if;
        else
          for v_kw, v_j in select e.value, e.ordinality from jsonb_array_elements(v) with ordinality as e loop
            if jsonb_typeof(v_kw) <> 'string' then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('bad_keyword', v_ip || '.keywords[' || (v_j - 1) || ']'); end if; continue; end if;
            v_t := public._unified_clean_text(v_kw #>> '{}');
            if v_t = '' then continue; end if;
            if char_length(v_t) > 60 then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('keyword_too_long', v_ip || '.keywords[' || (v_j - 1) || ']'); end if; continue; end if;
            if cardinality(v_kws) >= 60 then v_over := true; exit; end if;
            v_kws := v_kws || v_t;
          end loop;
          if v_over then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('too_many_keywords', v_ip || '.keywords'); end if; end if;
        end if;
      end if;

      if not v_ok then continue; end if;
      if v_aid = any (v_seen) then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('duplicate_asset', v_ip || '.asset_id'); end if; continue; end if;
      v_seen := v_seen || v_aid;
      v_it := jsonb_strip_nulls(jsonb_build_object(
        'asset_id', v_aid, 'title', v_title, 'creator_id', v_cid, 'creator_name', v_cname, 'downloads', v_dl,
        'content_type', v_ctype, 'category', public._unified_category(coalesce(v_ctype, '')),   -- never the submitted category
        'created_at', v_created, 'ai', v_ai, 'thumb_url', v_thumb, 'details_url', v_details, 'keywords', to_jsonb(v_kws)));
      v_items := v_items || v_it;
    end loop;
    if cardinality(v_items) = 0 then v_n := v_n + 1; if v_n <= 200 then v_errs := v_errs || public._unified_e('no_items', 'items'); end if; end if;
  end if;

  if v_n > 0 then
    return jsonb_build_object('ok', false, 'errors', to_jsonb(v_errs), 'error_count', v_n, 'clean', null);
  end if;
  v_clean := jsonb_strip_nulls(jsonb_build_object(
    'format', 'metazone.search-package', 'version', 1, 'exported_at', v_exported, 'app_version', v_appv,
    'search', v_search || jsonb_build_object('count', cardinality(v_items)),
    'items', to_jsonb(v_items)));
  return jsonb_build_object('ok', true, 'errors', '[]'::jsonb, 'error_count', 0, 'clean', v_clean);
end $$;

-- The one-argument form the submit function (Part 6B) calls: the clock is the database clock.
create or replace function public._unified_validate_package(p_payload jsonb) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select public._unified_validate_package(p_payload, extract(epoch from now())::double precision)
$$;

-- ====================================================================== C. upload configuration (signed-in users)
-- What the future uploader needs and nothing else. Uploads OFF (or settings missing) = {enabled:false} and no limits: the app sends nothing.
-- No Admin-only value (auto_accept, hold_new_profiles, retention, updated_by) is ever returned.
create or replace function public.unified_upload_config() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare s public.unified_settings;
begin
  perform public._require_user();
  s := public._unified_settings();
  if s.id is null or s.upload_enabled is not true then
    return jsonb_build_object('enabled', false);
  end if;
  return jsonb_build_object('enabled', true, 'max_package_bytes', s.max_package_bytes, 'max_items', s.max_items,
                            'rate_per_hour', s.rate_per_hour, 'rate_per_day', s.rate_per_day, 'url_hosts', to_jsonb(s.url_hosts));
end $$;

-- ====================================================================== D. Part 6B: indexes (only what the submit checks need)
-- Rate limit: one user's rows by received_at (the hour and the day window are counted in one pass).
create index if not exists unified_uploads_user_received
  on public.unified_uploads (user_id, received_at);
-- Strike block: one user's UNCLEARED strikes in time order. Cleared strikes stay in the table as history and are never read by the block check.
create index if not exists unified_rejections_user_open
  on public.unified_rejections (user_id, at) where cleared_at is null;

-- ====================================================================== E. Part 6B: internal helpers (closed to every client role)
-- The ONE place for the numbers the submit function needs that are NOT Admin settings. Change them here, nowhere else.
--   strike_limit / strike_window_hours   PROVISIONAL. The plan says only "N strikes in M hours". 10 strikes inside 24 hours block the user until an Admin clears them.
--                                        10 (not a handful) because a legitimate app can collect a few strikes while Admin settings (link hosts) change under it.
--   ceiling_bytes / ceiling_items        NOT provisional: the format caps of the spec (4 MB compact JSON, 5000 items) = the upper limits of the Admin settings
--                                        (unified_settings CHECKs). A package above them can never come from the app, so only these earn a strike.
create or replace function public._unified_ingest_policy(
  out strike_limit integer, out strike_window_hours integer, out ceiling_bytes integer, out ceiling_items integer) returns record
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select 10, 24, 4194304, 5000
$$;

-- One strike. Not security definer: it only runs inside unified_submit_search (as its owner). The reason is cut to 200 characters and is built by the caller
-- from fixed codes only.
create or replace function public._unified_record_strike(p_user uuid, p_reason text) returns void
language sql set search_path = public, pg_temp as $$
  insert into public.unified_rejections (user_id, reason)
  values (p_user, pg_catalog.left(coalesce(nullif(pg_catalog.btrim(p_reason), ''), 'rejected'), 200))
$$;

-- ====================================================================== F. Part 6B: the submit RPC
-- Stores ONE valid Search Package for the CALLER as a `pending` row of unified_uploads. Response shapes and the check order are in the header of this file.
-- The caller's identity is auth.uid() and nothing in the payload is ever used as an identity. Writes: unified_uploads (a stored or duplicate row) and
-- unified_rejections (a strike); no other table. All writes happen inside the caller's transaction. Refusals RETURN (they never raise), so a strike is kept.
create or replace function public.unified_submit_search(p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid       uuid;
  s         public.unified_settings;
  v_limit   integer;                 -- policy (see _unified_ingest_policy)
  v_window  integer;
  v_ceil_b  integer;
  v_ceil_i  integer;
  v_payload jsonb := coalesce(p_payload, 'null'::jsonb);     -- SQL NULL is judged by the validator like any other non-object
  v_blocked boolean;
  v_hour    bigint;
  v_day     bigint;
  v_retry   timestamptz;
  v_len     integer;
  v_size    integer;
  v_cnt     integer;
  v_res     jsonb;
  v_errs    jsonb;
  v_codes   text;
  v_clean   jsonb;
  v_sha     text;
  v_kind    text;
  v_label   text;
  v_cid     text;
  v_query   text;
  v_at      timestamptz;
  v_appv    text;
  v_items   integer;
  v_dup     boolean;
begin
  uid := public._require_user();                                   -- 1. signed in

  begin                                                            -- from here on an unexpected error becomes {ok:false, code:'server_error'}
    s := public._unified_settings();
    if s.id is null or s.upload_enabled is not true then           -- 2. uploads ON (a missing settings row reads as OFF)
      return jsonb_build_object('ok', false, 'code', 'upload_disabled');
    end if;

    -- One submission at a time per user: the strike count, the rate count and the duplicate check cannot race against each other for the same user.
    perform pg_advisory_xact_lock(hashtext('mz_unified_submit:' || uid::text));
    select p.strike_limit, p.strike_window_hours, p.ceiling_bytes, p.ceiling_items
      into v_limit, v_window, v_ceil_b, v_ceil_i
      from public._unified_ingest_policy() p;

    -- 3. strike block: blocked while ANY v_limit uncleared strikes lie within v_window hours of each other (lag looks v_limit - 1 strikes back).
    select exists (
             select 1
               from (select r.at, lag(r.at, v_limit - 1) over (order by r.at, r.id) as first_at
                       from public.unified_rejections r
                      where r.user_id = uid and r.cleared_at is null) q
              where q.first_at is not null and q.at - q.first_at <= make_interval(hours => v_window))
      into v_blocked;
    if v_blocked then
      return jsonb_build_object('ok', false, 'code', 'blocked');
    end if;

    -- 4 + 5. rate limits: this user's app submissions (duplicates included) in the last hour / day, counted from received_at.
    select count(*) filter (where u.received_at > now() - interval '1 hour'), count(*)
      into v_hour, v_day
      from public.unified_uploads u
     where u.user_id = uid and u.source = 'app' and u.received_at > now() - interval '24 hours';
    if v_hour >= s.rate_per_hour then
      -- retry_after = when enough old rows have left the window for one more submission (the (count - limit + 1)-th oldest one)
      select u.received_at + interval '1 hour' into v_retry
        from public.unified_uploads u
       where u.user_id = uid and u.source = 'app' and u.received_at > now() - interval '1 hour'
       order by u.received_at offset (v_hour - s.rate_per_hour) limit 1;
      return jsonb_build_object('ok', false, 'code', 'rate_limit_hour', 'retry_after', v_retry);
    end if;
    if v_day >= s.rate_per_day then
      select u.received_at + interval '24 hours' into v_retry
        from public.unified_uploads u
       where u.user_id = uid and u.source = 'app' and u.received_at > now() - interval '24 hours'
       order by u.received_at offset (v_day - s.rate_per_day) limit 1;
      return jsonb_build_object('ok', false, 'code', 'rate_limit_day', 'retry_after', v_retry);
    end if;

    -- 6. size and item count against the Admin limits. jsonb::text is never shorter than the compact JSON text, so the exact compact size is only
    -- worked out when that quick upper bound is over the limit. A non-object payload skips the item count (the validator refuses it in step 7).
    v_len  := octet_length(v_payload::text);
    v_size := v_len;
    if v_len > s.max_package_bytes then
      v_size := public._unified_compact_size(v_payload);
    end if;
    if v_size > s.max_package_bytes then
      if v_size > v_ceil_b then
        perform public._unified_record_strike(uid, 'too_large');
      end if;
      return jsonb_build_object('ok', false, 'code', 'too_large');
    end if;
    if jsonb_typeof(v_payload) = 'object' and jsonb_typeof(v_payload -> 'items') = 'array' then
      v_cnt := jsonb_array_length(v_payload -> 'items');
      if v_cnt > s.max_items then
        if v_cnt > v_ceil_i then
          perform public._unified_record_strike(uid, 'too_many_items');
        end if;
        return jsonb_build_object('ok', false, 'code', 'too_many_items');
      end if;
    end if;

    -- 7. validation: the Part 6A validator, called as is (nothing of its rules is repeated here).
    v_res := public._unified_validate_package(v_payload);
    if (v_res ->> 'ok')::boolean is not true then
      -- the strike reason = at most 5 distinct error CODES from the fixed vocabulary + the error count: no path, no key, no payload text
      select string_agg(q.c, ',' order by q.c) into v_codes
        from (select distinct t.e ->> 'code' as c
                from jsonb_array_elements(v_res -> 'errors') as t(e)
               order by 1 limit 5) q;
      -- the answer lists at most 10 errors as {code, path}; a path can only echo the caller's own key name (cut to 60 characters by the validator)
      select coalesce(jsonb_agg(jsonb_build_object('code', x.e ->> 'code', 'path', x.e ->> 'path') order by x.n), '[]'::jsonb)
        into v_errs
        from (select t.e, t.n
                from jsonb_array_elements(v_res -> 'errors') with ordinality as t(e, n)
               order by t.n limit 10) x;
      perform public._unified_record_strike(uid, 'invalid_package: ' || coalesce(v_codes, 'unknown') || ' (' || coalesce(v_res ->> 'error_count', '?') || ' errors)');
      return jsonb_build_object('ok', false, 'code', 'invalid_package', 'errors', v_errs, 'error_count', v_res -> 'error_count');
    end if;
    v_clean := v_res -> 'clean';
    if v_clean is null or jsonb_typeof(v_clean) <> 'object' then
      raise exception 'validator returned no clean package';       -- cannot happen when ok is true; caught below as server_error
    end if;

    -- 8. duplicate (this user only). The hash is taken over the clean package without the two export-time fields (see the header).
    v_sha   := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(((v_clean - 'exported_at') - 'app_version')::text, 'UTF8')), 'hex');
    v_kind  := v_clean #>> '{search,kind}';
    v_label := v_clean #>> '{search,label}';
    v_cid   := v_clean #>> '{search,creator_id}';               -- only profile searches carry one
    v_query := v_clean #>> '{search,query}';                     -- absent -> NULL
    v_at    := to_timestamp((v_clean #>> '{search,searched_at}')::double precision);
    v_appv  := v_clean ->> 'app_version';
    v_items := jsonb_array_length(v_clean -> 'items');

    v_dup := exists (select 1 from public.unified_uploads u
                      where u.user_id = uid and u.payload_sha256 = v_sha and u.status <> 'duplicate');
    if not v_dup then
      -- 9. store as pending. The unique index (user_id, payload_sha256) is only a backstop here: the advisory lock already serialises this user.
      begin
        insert into public.unified_uploads
          (user_id, source, kind, label, creator_id, query, searched_at, item_count, payload, payload_sha256, status, app_version)
        values
          (uid, 'app', v_kind, v_label, v_cid, v_query, v_at, v_items, v_clean, v_sha, 'pending', v_appv);
      exception when unique_violation then
        v_dup := true;
      end;
    end if;
    if v_dup then
      -- log the repeat as a small 'duplicate' row without payload (outside the unique index); the earlier row is never touched
      insert into public.unified_uploads
        (user_id, source, kind, label, creator_id, query, searched_at, item_count, payload, payload_sha256, status, app_version)
      values
        (uid, 'app', v_kind, v_label, v_cid, v_query, v_at, v_items, null, v_sha, 'duplicate', v_appv);
      return jsonb_build_object('ok', false, 'code', 'duplicate');
    end if;
    return jsonb_build_object('ok', true, 'code', 'stored', 'item_count', v_items);

  exception when others then
    -- no SQL error text, constraint name or detail ever reaches the caller; only the SQLSTATE is written to the server log
    raise log 'unified_submit_search: unexpected error, sqlstate %', sqlstate;
    return jsonb_build_object('ok', false, 'code', 'server_error');
  end;
end $$;

-- ====================================================================== G. privileges
-- Supabase grants EXECUTE on new functions to anon / authenticated by default: take it back everywhere, then grant only what is meant.
revoke all on function
  public._unified_e(text, text), public._unified_clean_text(text), public._unified_text(jsonb, integer, boolean),
  public._unified_date_ok(text), public._unified_url_ok(text, text[]), public._unified_compact_size(jsonb),
  public._unified_validate_package(jsonb, double precision), public._unified_validate_package(jsonb),
  public._unified_ingest_policy(), public._unified_record_strike(uuid, text),
  public.unified_upload_config(), public.unified_submit_search(jsonb)
  from public, anon, authenticated;
grant execute on function public.unified_upload_config() to authenticated;      -- refuses signed-out callers inside (_require_user)
grant execute on function public.unified_submit_search(jsonb) to authenticated; -- same: _require_user() is its first statement; no user-id argument
-- (the two helpers and the validator get no grant: they only run inside the security-definer function above)

commit;
