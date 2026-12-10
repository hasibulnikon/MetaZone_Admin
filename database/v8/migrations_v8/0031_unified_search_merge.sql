-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0041. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0041 (v1.0.1, Unified Search Part 7A + 7B): MERGE ENGINE + AUTO-ACCEPT. Run AFTER 0040 (needs 0039 + 0040).
-- Forward-only, idempotent, ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/.
--
-- THIS FILE IS PART 7A ONLY: the one internal function that merges ONE stored upload into the shared library. It is built so that the later Part 7
-- stages (auto-accept inside unified_submit_search, Admin accept) can call it. Later Part 7 stages continue THIS file (as 6B continued 0040); Part 8 keeps 0042.
-- PART 7B (added to this same file): _unified_premerge_check(jsonb) (read-only: new contributors for hold_new_profiles, outlier assets) and a replacement of
-- unified_submit_search(jsonb) that, after storing the upload as pending, auto-accepts it when unified_settings.auto_accept IS TRUE, no hold applies and no outlier
-- is found (merge, then status = 'auto_accepted', decided_at = now(), decided_by NULL). The user answer is the unchanged Part 6B answer. See the P07B handoff.
-- NOT in this file: accept / reject / revoke / list / get RPCs, payload retention, strike clearing, plan 5.4 rule 5 second clause (owner decision open).
--
--   _unified_merge_upload(p_upload_id bigint) returns jsonb      INTERNAL. security definer, fixed search_path, revoked from public / anon / authenticated.
--                                                                No user id argument. The CALLER owns the upload status (pending -> accepted ...): this function never
--                                                                reads a setting, never decides acceptance and never writes unified_uploads.
-- ANSWER (expected refusals RETURN, like unified_submit_search; an unexpected SQL error RAISES and aborts the caller's block / transaction, so a merge is all-or-nothing)
--   {ok:false, code:'not_found'}    no such upload (or NULL id)
--   {ok:false, code:'duplicate'}    the row is a status 'duplicate' marker (it has no payload by design)
--   {ok:false, code:'no_payload'}   payload is NULL or not a JSON object (e.g. already cleared by retention)
--   {ok:false, code:'bad_payload'}  stored payload is not the shape Part 6B stores (format / version / search / items / kind / searched_at / ids)
--   {ok:true,  code:'merged', upload_id, kind, items, profiles, profiles_created, assets_new, assets_updated, assets_kept_newer, sources_new, snapshots}
-- Status other than 'duplicate' is NOT judged here (the caller must only merge an upload it is accepting). Re-merging the same upload is harmless (see IDEMPOTENT below).
-- The stored payload is trusted only because Part 6B stores the validator's `clean` package; no second validator exists here, table CHECKs are the last line.
--
-- MERGE RULES (plan 5.4), in the order they run
--  0 One transaction-level advisory lock 'mz_unified_merge' serialises ALL merges (one library, rare writes). It stops row-lock deadlocks between merges that share
--    assets / profiles. Lock order is always: per-user submit lock (0040), then this one; nobody takes them the other way round.
--  1 PROFILES. Items are grouped by their OWN creator_id; one unified_profiles row per contributor (insert when missing, never a duplicate).
--    name: candidate = for the searched profile (kind 'profile', creator = search.creator_id) search.profile_name, else the most frequent non-empty item creator_name
--          (ties: alphabetical). An empty name never replaces a stored one; a non-empty name fills an empty stored name; otherwise the candidate replaces the stored name
--          only when the package searched_at >= the newest snapshot_at of the contributor's EXISTING assets (so an old package, e.g. an Admin import of an old backup,
--          cannot bring back an outdated name). A contributor without assets yet takes the candidate.
--    enabled and note are never touched. first_seen is never touched. has_full_scan: becomes true ONLY for the searched contributor of a 'profile' package (never for
--    other creators inside it, never for keyword / file packages) and is never set back to false here.
--  2 ASSETS. One row per asset_id with its own creator_id. category = _unified_category(content_type), never a submitted value. Insert when new; update an existing row
--    ONLY when package searched_at >= stored snapshot_at (an older package never overwrites). first_seen is kept; snapshot_at / last_upload_id become those of the winner.
--    An ABSENT optional value (empty title / content_type, no created_at / thumb_url / details_url, no keywords) does not erase a stored value (absent is not "cleared");
--    category is recomputed from the resulting content_type. downloads, ai and creator_id are plain newest-wins. The `search` column is GENERATED, it follows title / keywords.
--  3 SOURCES. Every asset of the package gets an (asset_id, upload_id) row, also when the package was older and changed nothing. Rows of other uploads are never touched;
--    the primary key means no duplicate pair.
--  4 SNAPSHOTS. taken_at = package searched_at. A row is written only when downloads differ from the newest earlier snapshot of that asset (no earlier snapshot = first row).
--    The unique index unified_asset_snapshots_day_uq (one per asset per UTC day) is honoured with ON CONFLICT on its exact expression, DO NOTHING.
--  5 STATISTICS (one grouped update for the affected contributors = the package's creators + the previous creators of assets that moved to another creator):
--    asset_count = real count of the contributor's assets; upload_count = number of DISTINCT uploads linked (unified_asset_sources) to the contributor's assets, so it
--    rises once per upload, never once per asset, and a later revoke only has to re-run the same count; last_update = now() for contributors that gained a NEW source link
--    in this merge (not on a repeat of the same upload).
-- IDEMPOTENT: the same upload merged twice leaves the same rows (assets rewritten with the same values, no new sources, no new snapshot, counts recomputed).
--
-- NOT VERIFIED (nothing was run; all for T2): that this file parses; INSERT ... SELECT DISTINCT ON ... ORDER BY ... ON CONFLICT; jsonb_to_recordset with a text[] column;
-- ON CONFLICT on the expression index of 0039; the correlated sub-selects inside DO UPDATE; data-modifying CTE + join in the sources step; the lock under parallel merges;
-- performance with 5000 items.

begin;

do $$ begin
  if to_regclass('public.unified_uploads') is null
     or to_regclass('public.unified_profiles') is null
     or to_regclass('public.unified_assets') is null
     or to_regclass('public.unified_asset_sources') is null
     or to_regclass('public.unified_asset_snapshots') is null
     or to_regclass('public.unified_asset_snapshots_day_uq') is null
     or to_regprocedure('public._unified_category(text)') is null
     or to_regprocedure('public._unified_ingest_policy()') is null
     or to_regprocedure('public._unified_validate_package(jsonb)') is null
     or to_regprocedure('public._unified_settings()') is null
     or to_regprocedure('public.unified_submit_search(jsonb)') is null then
    raise exception '0041 needs 0039 and 0040 (unified tables, snapshot day index, _unified_category, _unified_ingest_policy): run the earlier migrations first';
  end if;
end $$;

create or replace function public._unified_merge_upload(p_upload_id bigint) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_up             public.unified_uploads;
  v_search         jsonb;
  v_items          jsonb;
  v_kind           text;
  v_scid           text;
  v_pname          text;
  v_at             timestamptz;
  v_ceiling_items  integer;
  v_creators       text[];
  v_moved_from     text[];
  v_stats          text[];
  v_touched        text[];
  v_total          integer;     -- distinct assets in the package
  v_existing       integer;     -- of those, already in the library before this merge
  v_prof_before    integer;     -- of the package's creators, already profiles before this merge
  v_written        integer;     -- assets inserted or updated (an older package updates nothing)
  v_links_new      integer;
  v_snaps          integer;
begin
  if p_upload_id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  perform pg_advisory_xact_lock(hashtext('mz_unified_merge'));                      -- 0. all merges one at a time (held to the end of the caller's transaction)

  select * into v_up from public.unified_uploads u where u.id = p_upload_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'upload_id', p_upload_id);
  end if;
  if v_up.status = 'duplicate' then
    return jsonb_build_object('ok', false, 'code', 'duplicate', 'upload_id', p_upload_id);
  end if;
  if v_up.payload is null or jsonb_typeof(v_up.payload) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'no_payload', 'upload_id', p_upload_id);
  end if;

  -- shape of what Part 6B stores (the validator's clean package). Cheap sanity only, no second validator. Nested ifs: OR does not short-circuit in SQL.
  v_search := v_up.payload -> 'search';
  v_items  := v_up.payload -> 'items';
  if (v_up.payload ->> 'format') is distinct from 'metazone.search-package'
     or (v_up.payload -> 'version') is distinct from '1'::jsonb
     or v_search is null or jsonb_typeof(v_search) <> 'object'
     or v_items  is null or jsonb_typeof(v_items)  <> 'array' then
    return jsonb_build_object('ok', false, 'code', 'bad_payload', 'upload_id', p_upload_id);
  end if;
  select p.ceiling_items into v_ceiling_items from public._unified_ingest_policy() p;
  if jsonb_array_length(v_items) not between 1 and v_ceiling_items then
    return jsonb_build_object('ok', false, 'code', 'bad_payload', 'upload_id', p_upload_id);
  end if;

  v_kind  := v_search ->> 'kind';
  v_scid  := v_search ->> 'creator_id';
  v_pname := nullif(v_search ->> 'profile_name', '');
  if coalesce(v_kind, '') not in ('profile', 'keyword', 'file')
     or coalesce(v_search ->> 'searched_at', '') !~ '^[0-9]{9,11}$'
     or (v_kind = 'profile' and coalesce(v_scid, '') !~ '^[0-9]{5,12}$') then
    return jsonb_build_object('ok', false, 'code', 'bad_payload', 'upload_id', p_upload_id);
  end if;
  v_at := to_timestamp((v_search ->> 'searched_at')::double precision);              -- the package's own search time: asset snapshot_at AND snapshot taken_at

  if exists (select 1
               from jsonb_to_recordset(v_items) as x(asset_id text, creator_id text)
              where coalesce(x.asset_id, '') !~ '^[0-9]{6,12}$' or coalesce(x.creator_id, '') !~ '^[0-9]{5,12}$') then
    return jsonb_build_object('ok', false, 'code', 'bad_payload', 'upload_id', p_upload_id);
  end if;

  -- state BEFORE any write: the package's creators, how many already have a profile, which assets already exist and under which creator
  select array_agg(distinct x.creator_id), count(distinct x.asset_id)::integer
    into v_creators, v_total
    from jsonb_to_recordset(v_items) as x(asset_id text, creator_id text);

  select count(*)::integer into v_prof_before
    from public.unified_profiles p where p.creator_id = any (v_creators);

  select count(distinct a.asset_id)::integer, array_agg(distinct a.creator_id) filter (where a.creator_id <> x.creator_id)
    into v_existing, v_moved_from
    from jsonb_to_recordset(v_items) as x(asset_id text, creator_id text)
    join public.unified_assets a on a.asset_id = x.asset_id;

  -- 1. PROFILES (before the assets, so the name rule still sees the contributors' previous snapshot_at values)
  insert into public.unified_profiles as p (creator_id, name, has_full_scan, first_seen, last_update, upload_count, asset_count)
  select g.creator_id,
         coalesce(case when g.creator_id = v_scid then v_pname end, g.nm, ''),
         (v_kind = 'profile' and g.creator_id = v_scid),
         now(), now(), 0, 0
    from (select c.creator_id,
                 (array_agg(c.nm order by c.cnt desc, c.nm) filter (where c.nm is not null))[1] as nm
            from (select x.creator_id, nullif(btrim(x.creator_name), '') as nm, count(*) as cnt
                    from jsonb_to_recordset(v_items) as x(creator_id text, creator_name text)
                   group by x.creator_id, nullif(btrim(x.creator_name), '')) c
           group by c.creator_id) g
   order by g.creator_id
  on conflict (creator_id) do update set
    name = case
             when excluded.name = '' then p.name
             when p.name = '' then excluded.name
             when v_at >= coalesce((select max(a.snapshot_at) from public.unified_assets a where a.creator_id = p.creator_id), '-infinity'::timestamptz)
               then excluded.name
             else p.name
           end,
    has_full_scan = p.has_full_scan or excluded.has_full_scan;                      -- enabled, note, first_seen are not in this list: they stay as they are

  -- 2. ASSETS (newest wins; an older package never overwrites). first_seen is not in either list: new rows get the default, existing rows keep theirs.
  insert into public.unified_assets as a
    (asset_id, creator_id, title, category, content_type, downloads, created_at, ai, thumb_url, details_url, keywords, snapshot_at, last_upload_id)
  select distinct on (x.asset_id)
         x.asset_id, x.creator_id, coalesce(x.title, ''),
         public._unified_category(coalesce(x.content_type, '')),                    -- never the submitted category
         coalesce(x.content_type, ''), coalesce(x.downloads, 0), x.created_at, coalesce(x.ai, false),
         x.thumb_url, x.details_url, coalesce(x.keywords, '{}'::text[]), v_at, p_upload_id
    from jsonb_to_recordset(v_items) as x(asset_id text, creator_id text, title text, content_type text, downloads bigint,
                                          created_at date, ai boolean, thumb_url text, details_url text, keywords text[])
   order by x.asset_id
  on conflict (asset_id) do update set
    creator_id     = excluded.creator_id,
    title          = coalesce(nullif(excluded.title, ''), a.title),
    content_type   = coalesce(nullif(excluded.content_type, ''), a.content_type),
    category       = public._unified_category(coalesce(nullif(excluded.content_type, ''), a.content_type)),
    downloads      = excluded.downloads,
    created_at     = coalesce(excluded.created_at, a.created_at),
    ai             = excluded.ai,
    thumb_url      = coalesce(excluded.thumb_url, a.thumb_url),
    details_url    = coalesce(excluded.details_url, a.details_url),
    keywords       = case when cardinality(excluded.keywords) > 0 then excluded.keywords else a.keywords end,
    snapshot_at    = excluded.snapshot_at,
    last_upload_id = excluded.last_upload_id
  where a.snapshot_at <= excluded.snapshot_at;
  get diagnostics v_written = row_count;                                              -- inserted + updated; assets skipped because the stored data is newer are not counted

  -- 3. SOURCES: every asset of the package is linked to this upload, even when the package was older. New links also tell which contributors gained something.
  with ins as (
    insert into public.unified_asset_sources (asset_id, upload_id)
    select x.asset_id, p_upload_id
      from jsonb_to_recordset(v_items) as x(asset_id text)
     group by x.asset_id
     order by x.asset_id
    on conflict (asset_id, upload_id) do nothing
    returning asset_id
  )
  select count(*)::integer, coalesce(array_agg(distinct a.creator_id), '{}'::text[])
    into v_links_new, v_touched
    from ins join public.unified_assets a on a.asset_id = ins.asset_id;

  -- 4. SNAPSHOTS: only when downloads differ from the newest earlier snapshot (none = first row); at most one per asset per UTC day (the 0039 unique index)
  insert into public.unified_asset_snapshots (asset_id, taken_at, downloads)
  select x.asset_id, v_at, coalesce(x.downloads, 0)
    from jsonb_to_recordset(v_items) as x(asset_id text, downloads bigint)
   where coalesce(x.downloads, 0) is distinct from
         (select s.downloads from public.unified_asset_snapshots s
           where s.asset_id = x.asset_id and s.taken_at <= v_at
           order by s.taken_at desc limit 1)
  on conflict (asset_id, ((taken_at at time zone 'UTC')::date)) do nothing;
  get diagnostics v_snaps = row_count;

  -- 5. STATISTICS: one grouped update for the affected contributors (package creators + previous creators of assets that moved)
  v_stats := v_creators || coalesce(v_moved_from, '{}'::text[]);
  update public.unified_profiles p set
    asset_count  = coalesce(ac.n, 0),
    upload_count = coalesce(uc.n, 0),
    last_update  = case when p.creator_id = any (v_touched) then greatest(p.last_update, now()) else p.last_update end
    from (select distinct u.creator_id from unnest(v_stats) as u(creator_id)) t
    left join (select a.creator_id, count(*)::integer as n
                 from public.unified_assets a
                where a.creator_id = any (v_stats)
                group by a.creator_id) ac on ac.creator_id = t.creator_id
    left join (select a.creator_id, count(distinct s.upload_id)::integer as n
                 from public.unified_asset_sources s
                 join public.unified_assets a on a.asset_id = s.asset_id
                where a.creator_id = any (v_stats)
                group by a.creator_id) uc on uc.creator_id = t.creator_id
   where p.creator_id = t.creator_id;

  return jsonb_build_object(
    'ok', true, 'code', 'merged', 'upload_id', p_upload_id, 'kind', v_kind,
    'items', v_total, 'profiles', cardinality(v_creators), 'profiles_created', cardinality(v_creators) - v_prof_before,
    'assets_new', v_total - v_existing, 'assets_updated', v_written - (v_total - v_existing), 'assets_kept_newer', v_total - v_written,
    'sources_new', v_links_new, 'snapshots', v_snaps);
end $$;

-- ====================================================================== Part 7B: read-only pre-merge check (internal)
-- Takes the validator's clean package and looks ONLY at the current library. Writes nothing. Must run BEFORE _unified_merge_upload (the merge creates profiles
-- and overwrites downloads, so the state it compares against is gone afterwards). Not security definer: it only runs inside unified_submit_search (as its owner).
--   new_profiles / hold_new   how many contributor ids of the package have NO unified_profiles row yet; hold_new = (new_profiles > 0). The caller applies the
--                             hold_new_profiles setting.
--   outlier_assets / outlier  plan 5.4 rule 5, FIRST clause only: an asset already in the library whose stored value the merge WOULD overwrite (package searched_at
--                             >= stored snapshot_at) and whose incoming downloads are > 1000 AND > 10 x the stored downloads. (A stored 0 therefore flags any incoming
--                             value above 1000.) Older packages that would not overwrite are not compared.
--   NOT IMPLEMENTED: plan 5.4 rule 5, SECOND clause ("a package changes > 30 % of an existing profile's assets by > 5x"): denominator, direction and floor are not
--   defined in the plan. Owner decision needed, see the 7B handoff. No threshold was invented.
create or replace function public._unified_premerge_check(p_payload jsonb) returns jsonb
language plpgsql set search_path = public, pg_temp as $$
declare
  v_items jsonb;
  v_at    timestamptz;
  v_new   integer;
  v_out   integer;
begin
  if p_payload is null or jsonb_typeof(p_payload) is distinct from 'object'
     or jsonb_typeof(p_payload -> 'items') is distinct from 'array'
     or coalesce(p_payload #>> '{search,searched_at}', '') !~ '^[0-9]{9,11}$' then
    raise exception 'premerge check: unexpected package shape';   -- cannot happen for a validator-clean package; the caller turns it into server_error
  end if;
  v_items := p_payload -> 'items';
  v_at    := to_timestamp((p_payload #>> '{search,searched_at}')::double precision);

  select count(distinct x.creator_id)::integer into v_new
    from jsonb_to_recordset(v_items) as x(creator_id text)
   where x.creator_id is not null
     and not exists (select 1 from public.unified_profiles p where p.creator_id = x.creator_id);

  select count(*)::integer into v_out
    from (select distinct on (x.asset_id) x.asset_id, coalesce(x.downloads, 0) as downloads
            from jsonb_to_recordset(v_items) as x(asset_id text, downloads bigint)
           order by x.asset_id) i
    join public.unified_assets a on a.asset_id = i.asset_id
   where v_at >= a.snapshot_at and i.downloads > 1000 and i.downloads > 10 * a.downloads;

  return jsonb_build_object('new_profiles', v_new, 'hold_new', v_new > 0, 'outlier_assets', v_out, 'outlier', v_out > 0);
end $$;

-- ====================================================================== Part 7B: unified_submit_search with the auto-accept path
-- The Part 6B function (0040, section F) copied unchanged (signature, check order, codes, answers, locks) plus step 10 (auto-accept) and `returning id`.
-- It stays in this file because it now depends on the two functions above and on _unified_merge_upload.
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
  v_id      bigint;                  -- Part 7B: id of the row stored in step 9
  s2        public.unified_settings; -- Part 7B: settings re-read after the insert
  v_pre     jsonb;                   -- Part 7B: result of the read-only pre-merge check
  v_hold    boolean;
  v_out     boolean;
  v_mrg     jsonb;
  v_rows    integer;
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
          (uid, 'app', v_kind, v_label, v_cid, v_query, v_at, v_items, v_clean, v_sha, 'pending', v_appv)
        returning id into v_id;                                -- Part 7B: capture the new upload id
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

    -- 10. Part 7B: AUTO-ACCEPT. Everything above is the unchanged Part 6B path. The answer below never says pending / accepted / held / outlier.
    -- Settings are read again (_unified_settings), booleans only with IS TRUE: a missing row or NULL = OFF = the upload simply stays pending.
    s2 := public._unified_settings();
    if s2.id is not null and s2.auto_accept is true then
      -- Lock order: per-user submit lock (taken above), THEN the global merge lock. Taking it here, before the checks, means no other merge can create profiles or
      -- change downloads between the pre-merge check and our merge (the merge itself takes the same lock again: re-entrant in one session, no new order).
      perform pg_advisory_xact_lock(hashtext('mz_unified_merge'));
      v_pre := public._unified_premerge_check(v_clean);        -- READ-ONLY: must run before the merge (the merge overwrites what it compares)
      -- fail closed: anything but an explicit false counts as hold / outlier
      v_hold := s2.hold_new_profiles is true and ((v_pre ->> 'hold_new')::boolean) is distinct from false;
      v_out  := ((v_pre ->> 'outlier')::boolean) is distinct from false;
      if v_out then
        -- the flag is recorded whether or not the upload is also held for new profiles; nothing else on the row changes
        update public.unified_uploads u set flags = array_append(u.flags, 'outlier')
         where u.id = v_id and not ('outlier' = any (u.flags));
      end if;
      if not v_hold and not v_out then
        v_mrg := public._unified_merge_upload(v_id);
        if (v_mrg ->> 'ok')::boolean is not true then
          raise exception 'merge refused a stored upload';       -- unexpected: caught below as server_error, the block (merge included) is rolled back
        end if;
        update public.unified_uploads u set status = 'auto_accepted', decided_at = now(), decided_by = null
         where u.id = v_id and u.status = 'pending';
        get diagnostics v_rows = row_count;
        if v_rows <> 1 then
          raise exception 'auto-accept status update did not hit one row';
        end if;
      end if;
    end if;
    return jsonb_build_object('ok', true, 'code', 'stored', 'item_count', v_items);

  exception when others then
    -- no SQL error text, constraint name or detail ever reaches the caller; only the SQLSTATE is written to the server log
    raise log 'unified_submit_search: unexpected error, sqlstate %', sqlstate;
    return jsonb_build_object('ok', false, 'code', 'server_error');
  end;
end $$;

-- Supabase grants EXECUTE on new functions to anon / authenticated by default: take it back. Internal function: NO grant to any client role.
revoke all on function public._unified_merge_upload(bigint) from public, anon, authenticated;

-- Part 7B privileges: create or replace keeps them, but they are repeated so this file is self-contained. The pre-merge helper gets NO client grant.
revoke all on function public._unified_premerge_check(jsonb), public.unified_submit_search(jsonb) from public, anon, authenticated;
grant execute on function public.unified_submit_search(jsonb) to authenticated;   -- _require_user() is its first statement; no user-id argument

commit;
