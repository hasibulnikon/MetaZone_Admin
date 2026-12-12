-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0039. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0039 (v1.0.1, Unified Search Part 5): SERVER FOUNDATION. Run AFTER 0038 (needs 0001 + 0013).
-- Forward-only, idempotent, ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/.
--
-- WHAT THIS IS. Only the foundation of Unified Search: seven closed tables, the essential indexes, two internal helpers and the two Admin
-- settings RPCs. There is NO upload path, NO validation, NO merge, NO user access rule and NO read RPC here: those are Parts 6-10.
-- Nothing in this file touches an existing table, function or row (the only existing objects it calls are _require_admin() and _audit()).
--
-- TABLES (plan section 5.2; every table: RLS ON, no policy, NO grant to public / anon / authenticated = closed by default)
--   unified_settings         ONE row (id = true). Seeded with upload OFF, auto-accept OFF, hold-new-profiles OFF (fail closed).
--   unified_uploads          every submitted package (inbox + audit). Part 6 inserts, Part 7 decides.
--   unified_profiles         one row per contributor id (creator_id).
--   unified_assets           the shared asset records; `search` is a GENERATED tsvector (title weight A + keywords weight B, 'simple' config).
--   unified_asset_sources    (asset, upload) provenance, so one upload can be revoked.
--   unified_asset_snapshots  download history, at most one row per asset per UTC day (enforced by a unique index).
--   unified_rejections       refused submissions = strikes (can be cleared by an Admin: cleared_at / cleared_by).
-- HELPERS (internal, revoked from every client role)
--   _unified_settings()                    the singleton row (callers must test flags with `is true`: a missing row reads as all NULL = OFF).
--   _unified_category(text)                content type -> photos | vectors | videos | other. SAME table as backend/tracker/unified/categories.py classify().
--   _unified_search_vector(text, text[])   immutable wrapper that builds the `search` column (array_to_string is only STABLE, a generated column needs IMMUTABLE).
-- ADMIN RPCs (security definer, fixed search_path, _require_admin() first, NO user-id argument, granted to `authenticated` only)
--   admin_unified_get_settings()
--   admin_unified_set_settings(upload_enabled, auto_accept, hold_new_profiles, max_package_bytes, max_items, rate_per_hour, rate_per_day,
--                              payload_retention_days, url_hosts)   NULL = leave unchanged; every real change is written to control_audit.
--
-- DEFAULTS CHOSEN HERE (the plan gave no number; change them in Admin settings, not in code): rate_per_hour 30, rate_per_day 200.
-- max_package_bytes 4194304 and max_items 5000 are the Part 1 caps (schema.py MAX_PACKAGE_BYTES / MAX_ITEMS) and are also the upper limits an Admin may set.
-- url_hosts default = schema.py URL_HOSTS (a host matches itself and its sub-domains, so 'adobe.com' covers 'stock.adobe.com').

begin;

do $$ begin
  if to_regprocedure('public._require_admin()') is null
     or to_regprocedure('public._audit(text, text, jsonb)') is null
     or to_regclass('public.control_audit') is null
     or to_regclass('public.profiles') is null then
    raise exception '0039 needs 0001 (profiles, _require_admin) and 0013 (control_audit, _audit): run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== A. helpers needed by the tables
-- Builds the searchable text. IMMUTABLE on purpose (needed for the generated column); array_to_string on text[] has no locale-dependent output.
create or replace function public._unified_search_vector(p_title text, p_keywords text[]) returns tsvector
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, coalesce(p_title, '')), 'A')
      || pg_catalog.setweight(pg_catalog.to_tsvector('simple'::regconfig, coalesce(pg_catalog.array_to_string(p_keywords, ' '), '')), 'B')
$$;

-- Same rules, same order, same token sets as categories.py classify(content_type): video, then vector, then raster image, then other.
-- Python:  ct = value.strip().lower()[:80]   major, sep, minor = ct.partition("/")   token = ct.rsplit("/", 1)[-1]
create or replace function public._unified_category(p_content_type text) returns text
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare
  ct    text := left(lower(regexp_replace(coalesce(p_content_type, ''), '^\s+|\s+$', '', 'g')), 80);
  major text;
  minor text;
  token text;
begin
  if ct = '' then return 'other'; end if;
  if position('/' in ct) = 0 then
    major := ''; minor := ct;
  else
    major := split_part(ct, '/', 1);
    minor := substr(ct, position('/' in ct) + 1);
  end if;
  token := substring(ct from '[^/]*$');
  if major = 'video' or (major in ('', 'application') and token in
       ('video','mp4','mov','m4v','webm','avi','mpeg','mpg','mkv','wmv','quicktime','x-msvideo','x-matroska','x-m4v')) then
    return 'videos';
  end if;
  if (major in ('', 'image', 'application') and token in
       ('vector','svg','svg+xml','eps','ai','postscript','illustrator','x-eps','x-ai','vnd.adobe.illustrator'))
     or (major = 'image' and position('vector' in minor) > 0) then
    return 'vectors';
  end if;
  if major = 'image' or (major = '' and token in
       ('photo','jpeg','jpg','pjpeg','png','x-png','illustration','gif','webp','tif','tiff','bmp','heic','heif')) then
    return 'photos';                                  -- 'illustration' is folded into Photos on purpose (owner decision, plan 5.3)
  end if;
  return 'other';
end $$;

-- ====================================================================== B. tables
-- B1. settings: exactly one row.
create table if not exists public.unified_settings (
  id                     boolean primary key default true check (id),                    -- exactly one row can exist
  upload_enabled         boolean not null default false,                                 -- OFF: the server accepts nothing and the app sends nothing
  auto_accept            boolean not null default false,
  hold_new_profiles      boolean not null default false,
  max_package_bytes      integer not null default 4194304 check (max_package_bytes between 1024 and 4194304),
  max_items              integer not null default 5000    check (max_items between 1 and 5000),
  rate_per_hour          integer not null default 30      check (rate_per_hour between 1 and 1000),
  rate_per_day           integer not null default 200     check (rate_per_day between 1 and 10000),
  payload_retention_days integer not null default 30      check (payload_retention_days between 1 and 365),
  url_hosts              text[]  not null default array['stock.adobe.com', 'adobe.com', 'ftcdn.net']
                                 check (cardinality(url_hosts) between 1 and 50),
  updated_at             timestamptz not null default now(),
  updated_by             uuid,
  check (rate_per_day >= rate_per_hour)
);
insert into public.unified_settings (id) values (true) on conflict (id) do nothing;

-- B2. uploads (inbox + audit). user_id is kept as NULL if the account is ever deleted, so the audit row survives.
create table if not exists public.unified_uploads (
  id             bigint generated always as identity primary key,
  user_id        uuid references public.profiles(id) on delete set null,
  received_at    timestamptz not null default now(),
  source         text not null default 'app' check (source in ('app', 'admin_import')),
  kind           text check (kind in ('profile', 'keyword', 'file')),
  label          text check (char_length(label) <= 120),
  creator_id     text check (creator_id ~ '^[0-9]{5,12}$'),
  query          text check (char_length(query) <= 200),
  searched_at    timestamptz,
  item_count     integer not null default 0 check (item_count >= 0),
  payload        jsonb check (payload is null or jsonb_typeof(payload) = 'object'),     -- set to NULL after payload_retention_days once decided
  payload_sha256 text check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  status         text not null default 'pending'
                 check (status in ('pending', 'accepted', 'auto_accepted', 'rejected', 'revoked', 'duplicate')),
  flags          text[] not null default '{}',                                          -- e.g. 'outlier'
  reject_reason  text check (char_length(reject_reason) <= 500),
  decided_by     uuid,
  decided_at     timestamptz,
  app_version    text check (char_length(app_version) <= 32)
);
-- One stored copy per user and payload. A row marked 'duplicate' (if Part 6 chooses to log one) is outside the rule.
create unique index if not exists unified_uploads_user_sha_uq
  on public.unified_uploads (user_id, payload_sha256)
  where payload_sha256 is not null and status <> 'duplicate';

-- B3. profiles: one per contributor id.
create table if not exists public.unified_profiles (
  creator_id     text primary key check (creator_id ~ '^[0-9]{5,12}$'),
  name           text not null default '' check (char_length(name) <= 120),
  enabled        boolean not null default true,                                         -- false = hidden from users, data kept
  has_full_scan  boolean not null default false,                                        -- a profile-kind upload exists
  asset_count    integer not null default 0 check (asset_count >= 0),
  first_seen     timestamptz not null default now(),
  last_update    timestamptz not null default now(),
  upload_count   integer not null default 0 check (upload_count >= 0),
  note           text not null default '' check (char_length(note) <= 500)
);

-- B4. assets. No ON DELETE CASCADE from the profile: deleting a profile must remove its assets explicitly (backup first, Part 13).
create table if not exists public.unified_assets (
  asset_id       text primary key check (asset_id ~ '^[0-9]{6,12}$'),
  creator_id     text not null references public.unified_profiles(creator_id),
  title          text not null default '' check (char_length(title) <= 300),
  category       text not null check (category in ('photos', 'vectors', 'videos', 'other')),
  content_type   text not null default '' check (char_length(content_type) <= 60),
  downloads      bigint not null default 0 check (downloads between 0 and 1000000000),
  created_at     date,                                                                  -- the asset's own date; NULL = unknown (shown only under "All")
  ai             boolean not null default false,
  thumb_url      text check (char_length(thumb_url) <= 500),
  details_url    text check (char_length(details_url) <= 500),
  keywords       text[] not null default '{}' check (cardinality(keywords) <= 60),
  search         tsvector generated always as (public._unified_search_vector(title, keywords)) stored,
  snapshot_at    timestamptz not null,                                                  -- searched_at of the data that currently wins (merge rule 2)
  first_seen     timestamptz not null default now(),
  last_upload_id bigint references public.unified_uploads(id) on delete set null
);

-- B5. provenance.
create table if not exists public.unified_asset_sources (
  asset_id  text   not null references public.unified_assets(asset_id) on delete cascade,
  upload_id bigint not null references public.unified_uploads(id) on delete cascade,
  primary key (asset_id, upload_id)
);

-- B6. download snapshots. Part 7 writes with:  on conflict (asset_id, ((taken_at at time zone 'UTC')::date)) do nothing
create table if not exists public.unified_asset_snapshots (
  asset_id  text        not null references public.unified_assets(asset_id) on delete cascade,
  taken_at  timestamptz not null default now(),
  downloads bigint      not null check (downloads between 0 and 1000000000)
);

-- B7. rejections = strikes. Cleared strikes stay as history (cleared_at set) so abuse patterns remain visible.
create table if not exists public.unified_rejections (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  upload_id  bigint references public.unified_uploads(id) on delete set null,
  at         timestamptz not null default now(),
  reason     text not null check (char_length(reason) <= 500),
  cleared_at timestamptz,
  cleared_by uuid
);

-- ====================================================================== C. indexes (only what the planned queries need)
create index if not exists unified_assets_search_gin    on public.unified_assets using gin (search);
create index if not exists unified_assets_cat_created   on public.unified_assets (category, created_at);
create index if not exists unified_assets_downloads     on public.unified_assets (downloads);
create index if not exists unified_assets_creator       on public.unified_assets (creator_id);
create index if not exists unified_asset_sources_upload on public.unified_asset_sources (upload_id);                    -- revoke = find the assets of one upload
create unique index if not exists unified_asset_snapshots_day_uq
  on public.unified_asset_snapshots (asset_id, ((taken_at at time zone 'UTC')::date));                                  -- at most one snapshot per asset per UTC day

-- ====================================================================== D. security: closed by default
alter table public.unified_settings        enable row level security;
alter table public.unified_uploads         enable row level security;
alter table public.unified_profiles        enable row level security;
alter table public.unified_assets          enable row level security;
alter table public.unified_asset_sources   enable row level security;
alter table public.unified_asset_snapshots enable row level security;
alter table public.unified_rejections      enable row level security;
revoke all on public.unified_settings, public.unified_uploads, public.unified_profiles, public.unified_assets,
              public.unified_asset_sources, public.unified_asset_snapshots, public.unified_rejections
  from public, anon, authenticated;
revoke all on sequence public.unified_uploads_id_seq, public.unified_rejections_id_seq from public, anon, authenticated;

-- ====================================================================== E. internal: the settings row
create or replace function public._unified_settings() returns public.unified_settings
language sql stable security definer set search_path = public, pg_temp as $$
  select s.* from public.unified_settings s where s.id
$$;

-- ====================================================================== F. admin: read / change settings
create or replace function public.admin_unified_get_settings() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare s public.unified_settings; v_email text;
begin
  perform public._require_admin();
  select * into s from public.unified_settings where id;
  if not found then                                   -- row missing (never expected): report the fail-closed defaults
    return jsonb_build_object('upload_enabled', false, 'auto_accept', false, 'hold_new_profiles', false,
      'max_package_bytes', 4194304, 'max_items', 5000, 'rate_per_hour', 30, 'rate_per_day', 200, 'payload_retention_days', 30,
      'url_hosts', to_jsonb(array['stock.adobe.com', 'adobe.com', 'ftcdn.net']), 'updated_at', null, 'updated_by_email', null);
  end if;
  select p.email into v_email from public.profiles p where p.id = s.updated_by;
  return jsonb_build_object('upload_enabled', s.upload_enabled, 'auto_accept', s.auto_accept, 'hold_new_profiles', s.hold_new_profiles,
    'max_package_bytes', s.max_package_bytes, 'max_items', s.max_items, 'rate_per_hour', s.rate_per_hour, 'rate_per_day', s.rate_per_day,
    'payload_retention_days', s.payload_retention_days, 'url_hosts', to_jsonb(s.url_hosts),
    'updated_at', s.updated_at, 'updated_by_email', v_email);
end $$;

-- NULL = leave unchanged; at least one value is required. Values are validated against the RESULTING row (so rate_per_day >= rate_per_hour is
-- judged on the final pair). Only a real change is written, and every real change is audited (control_audit, action 'unified_settings_set').
create or replace function public.admin_unified_set_settings(
  p_upload_enabled         boolean default null,
  p_auto_accept            boolean default null,
  p_hold_new_profiles      boolean default null,
  p_max_package_bytes      integer default null,
  p_max_items              integer default null,
  p_rate_per_hour          integer default null,
  p_rate_per_day           integer default null,
  p_payload_retention_days integer default null,
  p_url_hosts              text[]  default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.unified_settings; n public.unified_settings; v_hosts text[]; v_h text; v_changed jsonb := '{}'::jsonb;
begin
  perform public._require_admin();
  if p_upload_enabled is null and p_auto_accept is null and p_hold_new_profiles is null and p_max_package_bytes is null
     and p_max_items is null and p_rate_per_hour is null and p_rate_per_day is null and p_payload_retention_days is null and p_url_hosts is null then
    raise exception 'nothing to change' using errcode = '22023';
  end if;
  if p_max_package_bytes is not null and p_max_package_bytes not between 1024 and 4194304 then
    raise exception 'max_package_bytes must be between 1024 and 4194304' using errcode = '22023'; end if;
  if p_max_items is not null and p_max_items not between 1 and 5000 then
    raise exception 'max_items must be between 1 and 5000' using errcode = '22023'; end if;
  if p_rate_per_hour is not null and p_rate_per_hour not between 1 and 1000 then
    raise exception 'rate_per_hour must be between 1 and 1000' using errcode = '22023'; end if;
  if p_rate_per_day is not null and p_rate_per_day not between 1 and 10000 then
    raise exception 'rate_per_day must be between 1 and 10000' using errcode = '22023'; end if;
  if p_payload_retention_days is not null and p_payload_retention_days not between 1 and 365 then
    raise exception 'payload_retention_days must be between 1 and 365' using errcode = '22023'; end if;
  if p_url_hosts is not null then
    -- plain host names only: lower-case, trimmed, no scheme / port / path / wildcard, at least one dot, de-duplicated, 1 to 50 entries
    select coalesce(array_agg(distinct lower(btrim(h))), '{}') into v_hosts from unnest(p_url_hosts) h where h is not null;
    if cardinality(v_hosts) not between 1 and 50 then
      raise exception 'url_hosts needs between 1 and 50 host names' using errcode = '22023'; end if;
    foreach v_h in array v_hosts loop
      if char_length(v_h) > 253 or v_h !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' then
        raise exception 'url_hosts: "%" is not a plain host name (no https://, port, path or wildcard)', left(v_h, 60) using errcode = '22023'; end if;
    end loop;
  end if;

  perform pg_advisory_xact_lock(hashtext('mz_unified_settings'));
  insert into public.unified_settings (id) values (true) on conflict (id) do nothing;
  select * into o from public.unified_settings where id for update;
  if coalesce(p_rate_per_day, o.rate_per_day) < coalesce(p_rate_per_hour, o.rate_per_hour) then
    raise exception 'rate_per_day (%) must not be lower than rate_per_hour (%)',
      coalesce(p_rate_per_day, o.rate_per_day), coalesce(p_rate_per_hour, o.rate_per_hour) using errcode = '22023'; end if;

  update public.unified_settings set
    upload_enabled         = coalesce(p_upload_enabled, upload_enabled),
    auto_accept            = coalesce(p_auto_accept, auto_accept),
    hold_new_profiles      = coalesce(p_hold_new_profiles, hold_new_profiles),
    max_package_bytes      = coalesce(p_max_package_bytes, max_package_bytes),
    max_items              = coalesce(p_max_items, max_items),
    rate_per_hour          = coalesce(p_rate_per_hour, rate_per_hour),
    rate_per_day           = coalesce(p_rate_per_day, rate_per_day),
    payload_retention_days = coalesce(p_payload_retention_days, payload_retention_days),
    url_hosts              = coalesce(v_hosts, url_hosts)
  where id returning * into n;

  -- only what really changed goes into the audit line: {"field": {"from": old, "to": new}}
  if n.upload_enabled is distinct from o.upload_enabled then
    v_changed := v_changed || jsonb_build_object('upload_enabled', jsonb_build_object('from', o.upload_enabled, 'to', n.upload_enabled)); end if;
  if n.auto_accept is distinct from o.auto_accept then
    v_changed := v_changed || jsonb_build_object('auto_accept', jsonb_build_object('from', o.auto_accept, 'to', n.auto_accept)); end if;
  if n.hold_new_profiles is distinct from o.hold_new_profiles then
    v_changed := v_changed || jsonb_build_object('hold_new_profiles', jsonb_build_object('from', o.hold_new_profiles, 'to', n.hold_new_profiles)); end if;
  if n.max_package_bytes is distinct from o.max_package_bytes then
    v_changed := v_changed || jsonb_build_object('max_package_bytes', jsonb_build_object('from', o.max_package_bytes, 'to', n.max_package_bytes)); end if;
  if n.max_items is distinct from o.max_items then
    v_changed := v_changed || jsonb_build_object('max_items', jsonb_build_object('from', o.max_items, 'to', n.max_items)); end if;
  if n.rate_per_hour is distinct from o.rate_per_hour then
    v_changed := v_changed || jsonb_build_object('rate_per_hour', jsonb_build_object('from', o.rate_per_hour, 'to', n.rate_per_hour)); end if;
  if n.rate_per_day is distinct from o.rate_per_day then
    v_changed := v_changed || jsonb_build_object('rate_per_day', jsonb_build_object('from', o.rate_per_day, 'to', n.rate_per_day)); end if;
  if n.payload_retention_days is distinct from o.payload_retention_days then
    v_changed := v_changed || jsonb_build_object('payload_retention_days', jsonb_build_object('from', o.payload_retention_days, 'to', n.payload_retention_days)); end if;
  if n.url_hosts is distinct from o.url_hosts then
    v_changed := v_changed || jsonb_build_object('url_hosts', jsonb_build_object('from', to_jsonb(o.url_hosts), 'to', to_jsonb(n.url_hosts))); end if;

  if v_changed <> '{}'::jsonb then
    update public.unified_settings set updated_at = now(), updated_by = auth.uid() where id returning * into n;
    perform public._audit('unified_settings_set', 'unified_settings', jsonb_build_object('changed', v_changed));
  end if;
  return public.admin_unified_get_settings() || jsonb_build_object('changed', v_changed <> '{}'::jsonb);
end $$;

-- ====================================================================== G. function privileges
-- Supabase grants EXECUTE on new functions to anon / authenticated by default: take it back everywhere, then grant only what is meant.
revoke all on function
  public._unified_search_vector(text, text[]), public._unified_category(text), public._unified_settings(),
  public.admin_unified_get_settings(),
  public.admin_unified_set_settings(boolean, boolean, boolean, integer, integer, integer, integer, integer, text[])
  from public, anon, authenticated;
grant execute on function
  public.admin_unified_get_settings(),
  public.admin_unified_set_settings(boolean, boolean, boolean, integer, integer, integer, integer, integer, text[])
  to authenticated;                                    -- admin_* refuse non-admins inside (_require_admin); the internal helpers stay closed

commit;
