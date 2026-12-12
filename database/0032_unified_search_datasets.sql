-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0042. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0042 (v1.0.1, Unified Search Part 7C): PIVOT TO ADMIN-MANAGED DATASETS. Run AFTER 0041 (needs 0039 + 0040; 0041 is only retired, not required).
-- Forward-only, idempotent, ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/. Migrations 0039, 0040 and 0041 are historical and untouched.
--
-- NEW DIRECTION. Only the owner/admin imports and manages central JSON datasets (Admin Panel, Parts 8-9). Users will only SEARCH and READ active server data
-- (later parts). There is NO user-facing submission or upload path any more. Each Adobe contributor (creator_id) has at most ONE active dataset. A replacement
-- dataset is stored as a CANDIDATE until the admin approves it; the previous active dataset is then ARCHIVED and can be restored later.
-- This file is the DATABASE FOUNDATION only: tables, constraints, guards, the cache counter and the retirement of the old workflow. It contains NO import, approve,
-- archive, restore or list RPC (Part 8), NO Admin UI (Part 9) and NO user read RPC.
--
-- A. RETIRED (dropped): unified_submit_search, unified_upload_config, _unified_premerge_check, _unified_merge_upload, _unified_record_strike, _unified_ingest_policy;
--    tables unified_rejections (strikes) and unified_asset_sources (asset-by-asset provenance); the old 9-argument admin_unified_set_settings; settings columns
--    upload_enabled, auto_accept, hold_new_profiles, rate_per_hour, rate_per_day, payload_retention_days; unified_assets.last_upload_id; two old unified_uploads indexes
--    (per-user duplicate, per-user rate limit).
-- B. KEPT unchanged: the strict SQL validator and all its helpers (0040: _unified_validate_package, _unified_e, _unified_clean_text, _unified_text, _unified_date_ok,
--    _unified_url_ok, _unified_compact_size), _unified_category, _unified_search_vector, _unified_settings, tables unified_settings / unified_uploads / unified_profiles /
--    unified_assets / unified_asset_snapshots. The package format and every validation rule are unchanged.
-- C. NEW:
--    unified_datasets      one row per dataset VERSION of one contributor. status candidate | active | archived. Stores the COMPLETE validated package (payload jsonb,
--                          the validator's `clean` package) so review, export, archive and restore never need the original file. Content is immutable once stored.
--    unified_library_state ONE row with library_version (bigint). Bumped automatically whenever a dataset becomes active or stops being active: user apps compare it
--                          to know when their cached results are stale. Later parts that change what users see without a dataset change (profile enabled flag, Part 13)
--                          must call _unified_bump_library_version().
--    unified_assets.dataset_id   every library asset belongs to the ACTIVE dataset of its contributor (composite FK (dataset_id, creator_id), plus a guard trigger).
--    unified_uploads             repurposed as the ADMIN IMPORT HISTORY / LOG (see section D).
--    admin_unified_get_settings() / admin_unified_set_settings(max_package_bytes, max_items, url_hosts): the settings RPCs reduced to what still exists.
--
-- DATASET RULES (enforced here, in the database)
--   * one ACTIVE dataset per contributor and one pending CANDIDATE per contributor (two partial unique indexes); version numbers are 1, 2, 3 ... per contributor;
--     the same content (payload_sha256) cannot be stored twice for a contributor (unique (creator_id, payload_sha256); re-importing an archived file = restore it instead).
--   * a dataset is ALWAYS inserted as `candidate`. Allowed changes: candidate -> active, candidate -> archived (a refused candidate is kept as history),
--     active -> archived, archived -> active (restore). Nothing else. The timestamps and admin ids of a change are set by the trigger itself (auth.uid()).
--   * an ACTIVE dataset cannot be deleted. Deleting a candidate or archived dataset is allowed at the table level (Part 8 decides whether it ever offers it).
--   * one dataset = one contributor: every item of the package must carry the dataset's creator_id (and search.creator_id, when present, must equal it).
--   * the trigger DERIVES item_count, payload_bytes (compact JSON size, same function as the validator), payload_sha256 (same recipe as 0040: clean package without
--     exported_at and app_version), searched_at and label from the payload, so those columns cannot disagree with it. Limits: 1..5000 items, <= 4194304 bytes.
--     The Admin-configurable max_package_bytes / max_items (settings) are checked by the Part 8 import RPC, as the ceilings are here.
--   * payload, creator_id, version and the derived columns never change after insert (only status, note and the lifecycle columns do).
-- LOCKING (for Part 8): the triggers do not serialise concurrent lifecycle changes. Every import / approve / archive / restore RPC must take ONE advisory lock
--   (suggested: pg_advisory_xact_lock(hashtext('mz_unified_datasets'))) and archive the old active dataset BEFORE activating the new one in the same transaction.
-- ASSETS (for Part 8): unified_assets now holds only assets of active datasets. Archiving a dataset means: set it archived, delete its assets (by dataset_id).
--   unified_asset_snapshots has NO foreign key to unified_assets any more (dropped here), so the daily download history SURVIVES archiving and restoring.
-- LEGACY COLUMNS left untouched on purpose: unified_profiles.has_full_scan and .upload_count (meaning from the old merge; Part 8 decides to ignore or repurpose them),
--   unified_assets.snapshot_at (will carry the dataset's searched_at).
--
-- DATA SAFETY. This file STOPS (changes nothing) on the first run if unified_assets already holds rows: assets from the old merge have no dataset and cannot be
-- converted safely here. The library was never filled by any released version (no SQL of 0039-0041 has been executed), so this is expected to be empty; if it is not,
-- back it up and ask for a conversion step. Old unified_uploads rows (if any) are KEPT as history. The strike table and the old provenance table are dropped.
--
-- NOT VERIFIED (nothing was run; all for T2): that this file parses; the DO blocks; dropping settings columns while _unified_settings() still returns the table type;
-- the composite foreign key; the guard triggers (incl. `select ... into new.version` and the ON DELETE SET NULL update of import_id passing the immutability check);
-- the insert-only trigger on unified_uploads; privileges for anon / authenticated.

begin;

-- ====================================================================== 0. prerequisites and data-safety stop
do $$ begin
  if to_regprocedure('public._require_admin()') is null
     or to_regprocedure('public._audit(text, text, jsonb)') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.unified_settings') is null
     or to_regclass('public.unified_uploads') is null
     or to_regclass('public.unified_profiles') is null
     or to_regclass('public.unified_assets') is null
     or to_regclass('public.unified_asset_snapshots') is null
     or to_regprocedure('public._unified_settings()') is null
     or to_regprocedure('public._unified_validate_package(jsonb)') is null
     or to_regprocedure('public._unified_compact_size(jsonb)') is null then
    raise exception '0042 needs 0001, 0013 and 0039-0040 (Unified Search tables and validator): run the earlier migrations first';
  end if;
end $$;

do $$ declare v_first boolean;
begin
  -- first run = unified_assets has no dataset_id column yet
  v_first := not exists (select 1 from pg_attribute where attrelid = 'public.unified_assets'::regclass and attname = 'dataset_id' and not attisdropped);
  if v_first then
    lock table public.unified_assets in share mode;
    if exists (select 1 from public.unified_assets) then
      raise exception '0042 stopped: unified_assets already holds rows from the old merge workflow; they have no dataset. Nothing was changed. Back them up and ask for a conversion step.';
    end if;
  end if;
end $$;

-- ====================================================================== A. retire the old user-submission workflow
drop function if exists public.unified_submit_search(jsonb);
drop function if exists public.unified_upload_config();
drop function if exists public._unified_premerge_check(jsonb);
drop function if exists public._unified_merge_upload(bigint);
drop function if exists public._unified_record_strike(uuid, text);
drop function if exists public._unified_ingest_policy();
drop function if exists public.admin_unified_set_settings(boolean, boolean, boolean, integer, integer, integer, integer, integer, text[]);

drop table if exists public.unified_rejections;        -- strikes: no user submissions any more
drop table if exists public.unified_asset_sources;     -- asset-by-asset provenance: replaced by unified_assets.dataset_id

-- ====================================================================== B. settings: only what still exists
-- (the table-level check rate_per_day >= rate_per_hour is dropped together with its columns)
alter table public.unified_settings
  drop column if exists upload_enabled,
  drop column if exists auto_accept,
  drop column if exists hold_new_profiles,
  drop column if exists rate_per_hour,
  drop column if exists rate_per_day,
  drop column if exists payload_retention_days;
-- kept: max_package_bytes (<= 4194304), max_items (<= 5000), url_hosts, updated_at, updated_by
insert into public.unified_settings (id) values (true) on conflict (id) do nothing;

create or replace function public.admin_unified_get_settings() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare s public.unified_settings; v_email text;
begin
  perform public._require_admin();
  select * into s from public.unified_settings where id;
  if not found then                                   -- row missing (never expected): report the defaults
    return jsonb_build_object('max_package_bytes', 4194304, 'max_items', 5000,
      'url_hosts', to_jsonb(array['stock.adobe.com', 'adobe.com', 'ftcdn.net']), 'updated_at', null, 'updated_by_email', null);
  end if;
  select p.email into v_email from public.profiles p where p.id = s.updated_by;
  return jsonb_build_object('max_package_bytes', s.max_package_bytes, 'max_items', s.max_items, 'url_hosts', to_jsonb(s.url_hosts),
    'updated_at', s.updated_at, 'updated_by_email', v_email);
end $$;

-- NULL = leave unchanged; at least one value is required. Every real change is audited (control_audit, action 'unified_settings_set'). Same rules as 0039.
-- Changing url_hosts affects future validation only; links inside stored datasets are not rewritten.
create or replace function public.admin_unified_set_settings(
  p_max_package_bytes integer default null,
  p_max_items         integer default null,
  p_url_hosts         text[]  default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.unified_settings; n public.unified_settings; v_hosts text[]; v_h text; v_changed jsonb := '{}'::jsonb;
begin
  perform public._require_admin();
  if p_max_package_bytes is null and p_max_items is null and p_url_hosts is null then
    raise exception 'nothing to change' using errcode = '22023';
  end if;
  if p_max_package_bytes is not null and p_max_package_bytes not between 1024 and 4194304 then
    raise exception 'max_package_bytes must be between 1024 and 4194304' using errcode = '22023'; end if;
  if p_max_items is not null and p_max_items not between 1 and 5000 then
    raise exception 'max_items must be between 1 and 5000' using errcode = '22023'; end if;
  if p_url_hosts is not null then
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

  update public.unified_settings set
    max_package_bytes = coalesce(p_max_package_bytes, max_package_bytes),
    max_items         = coalesce(p_max_items, max_items),
    url_hosts         = coalesce(v_hosts, url_hosts)
  where id returning * into n;

  if n.max_package_bytes is distinct from o.max_package_bytes then
    v_changed := v_changed || jsonb_build_object('max_package_bytes', jsonb_build_object('from', o.max_package_bytes, 'to', n.max_package_bytes)); end if;
  if n.max_items is distinct from o.max_items then
    v_changed := v_changed || jsonb_build_object('max_items', jsonb_build_object('from', o.max_items, 'to', n.max_items)); end if;
  if n.url_hosts is distinct from o.url_hosts then
    v_changed := v_changed || jsonb_build_object('url_hosts', jsonb_build_object('from', to_jsonb(o.url_hosts), 'to', to_jsonb(n.url_hosts))); end if;

  if v_changed <> '{}'::jsonb then
    update public.unified_settings set updated_at = now(), updated_by = auth.uid() where id returning * into n;
    perform public._audit('unified_settings_set', 'unified_settings', jsonb_build_object('changed', v_changed));
  end if;
  return public.admin_unified_get_settings() || jsonb_build_object('changed', v_changed <> '{}'::jsonb);
end $$;

-- ====================================================================== C. unified_uploads = ADMIN IMPORT HISTORY / LOG
-- One row per import event. user_id = the ADMIN who imported (not a regular user). status (new rows): 'imported' = a candidate dataset was stored,
-- 'rejected' = validation / limits failed and nothing was stored (reject_reason), 'duplicate' = identical dataset already stored. payload stays NULL for new rows
-- (the complete package lives in unified_datasets, never twice). Old rows of the retired app flow (source 'app', old statuses, payload) stay valid as history.
-- The rules for NEW rows are an INSERT-only trigger (a constraint would also fire on the ON DELETE SET NULL update when a user account is deleted).
drop index if exists public.unified_uploads_user_sha_uq;       -- old per-user duplicate rule
drop index if exists public.unified_uploads_user_received;     -- old per-user rate-limit index
create index if not exists unified_uploads_received_at on public.unified_uploads (received_at desc);

alter table public.unified_uploads alter column source set default 'admin_import';
alter table public.unified_uploads alter column status set default 'imported';
alter table public.unified_uploads drop constraint if exists unified_uploads_status_check;
alter table public.unified_uploads add constraint unified_uploads_status_check
  check (status in ('pending', 'accepted', 'auto_accepted', 'rejected', 'revoked', 'duplicate', 'imported'));    -- old values stay readable

create or replace function public._unified_uploads_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.source is distinct from 'admin_import' or new.payload is not null or new.status not in ('imported', 'rejected', 'duplicate') then
    raise exception 'unified_uploads is the admin import history: source admin_import, no payload, status imported / rejected / duplicate' using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists unified_uploads_guard on public.unified_uploads;
create trigger unified_uploads_guard before insert on public.unified_uploads
  for each row execute function public._unified_uploads_guard();

-- ====================================================================== D. library version (cache invalidation)
create table if not exists public.unified_library_state (
  id              boolean primary key default true check (id),            -- exactly one row
  library_version bigint  not null default 1 check (library_version >= 1),
  updated_at      timestamptz not null default now()
);
insert into public.unified_library_state (id) values (true) on conflict (id) do nothing;

-- Adds 1 and returns the new value. Called by the dataset trigger below; later parts call it for other visible changes (e.g. profile enabled flag).
create or replace function public._unified_bump_library_version() returns bigint
language sql security definer set search_path = public, pg_temp as $$
  update public.unified_library_state set library_version = library_version + 1, updated_at = now() where id returning library_version
$$;

create or replace function public._unified_library_version() returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select s.library_version from public.unified_library_state s where s.id
$$;

-- ====================================================================== E. datasets
create table if not exists public.unified_datasets (
  id             bigint generated always as identity primary key,
  creator_id     text not null check (creator_id ~ '^[0-9]{5,12}$'),                 -- no FK: a candidate may exist before the profile row (created on activation, Part 8)
  version        integer not null check (version >= 1),                              -- per contributor, set by the trigger
  status         text not null default 'candidate' check (status in ('candidate', 'active', 'archived')),
  label          text check (char_length(label) <= 120),                             -- derived: payload search.label
  searched_at    timestamptz not null,                                               -- derived: payload search.searched_at ("data as of")
  item_count     integer not null check (item_count between 1 and 5000),             -- derived
  payload_bytes  integer not null check (payload_bytes between 1 and 4194304),       -- derived: compact JSON size
  payload        jsonb not null check (jsonb_typeof(payload) = 'object'),            -- the COMPLETE validated package (the validator's clean package)
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),            -- derived (0040 recipe: without exported_at / app_version)
  import_id      bigint references public.unified_uploads(id) on delete set null,    -- the import-history row that created it
  note           text not null default '' check (char_length(note) <= 500),
  created_at     timestamptz not null default now(),
  created_by     uuid,                                                               -- admin (auth.uid()) unless given
  activated_at   timestamptz,
  activated_by   uuid,
  archived_at    timestamptz,
  archived_by    uuid,
  unique (creator_id, version),
  unique (id, creator_id),                                                           -- target of the composite FK from unified_assets
  unique (creator_id, payload_sha256),
  check (status <> 'active' or (activated_at is not null and archived_at is null)),
  check (status <> 'archived' or archived_at is not null)
);
create unique index if not exists unified_datasets_one_active_uq    on public.unified_datasets (creator_id) where status = 'active';
create unique index if not exists unified_datasets_one_candidate_uq on public.unified_datasets (creator_id) where status = 'candidate';
create index if not exists unified_datasets_status_created on public.unified_datasets (status, created_at desc);
create index if not exists unified_datasets_import         on public.unified_datasets (import_id) where import_id is not null;

-- Insert: derive and validate. Update: only status / note change; status moves follow the lifecycle; the trigger writes the timestamps. Delete: never an active one.
create or replace function public._unified_datasets_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  v_items jsonb;
  v_at    text;
  v_n     integer;
  v_bytes integer;
begin
  if tg_op = 'DELETE' then
    if old.status = 'active' then
      raise exception 'an active dataset cannot be deleted: archive it first' using errcode = '23000';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.status is distinct from 'candidate' then
      raise exception 'a dataset is always stored as a candidate first' using errcode = '23514';
    end if;
    v_items := new.payload -> 'items';
    v_at    := new.payload #>> '{search,searched_at}';
    if jsonb_typeof(new.payload) is distinct from 'object'
       or (new.payload ->> 'format') is distinct from 'metazone.search-package'
       or (new.payload -> 'version') is distinct from '1'::jsonb
       or jsonb_typeof(new.payload -> 'search') is distinct from 'object'
       or jsonb_typeof(v_items) is distinct from 'array'
       or coalesce(v_at, '') !~ '^[0-9]{9,11}$' then
      raise exception 'dataset payload is not a stored search package' using errcode = '23514';
    end if;
    v_n := jsonb_array_length(v_items);
    if v_n not between 1 and 5000 then
      raise exception 'dataset must have between 1 and 5000 items' using errcode = '23514';
    end if;
    if (new.payload #>> '{search,creator_id}') is not null and (new.payload #>> '{search,creator_id}') is distinct from new.creator_id then
      raise exception 'search.creator_id does not match the dataset contributor' using errcode = '23514';
    end if;
    if exists (select 1 from jsonb_array_elements(v_items) e where (e.value ->> 'creator_id') is distinct from new.creator_id) then
      raise exception 'every item of a dataset must belong to the dataset contributor' using errcode = '23514';
    end if;
    v_bytes := public._unified_compact_size(new.payload);
    if v_bytes > 4194304 then
      raise exception 'dataset is larger than 4194304 bytes' using errcode = '23514';
    end if;

    perform pg_advisory_xact_lock(hashtext('mz_unified_dataset:' || new.creator_id));      -- version numbers per contributor
    select coalesce(max(d.version), 0) + 1 into new.version from public.unified_datasets d where d.creator_id = new.creator_id;
    new.item_count     := v_n;
    new.payload_bytes  := v_bytes;
    new.payload_sha256 := encode(sha256(convert_to(((new.payload - 'exported_at') - 'app_version')::text, 'UTF8')), 'hex');
    new.searched_at    := to_timestamp(v_at::double precision);
    new.label          := nullif(left(btrim(coalesce(new.payload #>> '{search,label}', '')), 120), '');
    new.created_by     := coalesce(new.created_by, auth.uid());
    new.activated_at := null; new.activated_by := null; new.archived_at := null; new.archived_by := null;
    return new;
  end if;

  -- UPDATE: the content of a dataset version never changes
  if new.creator_id is distinct from old.creator_id or new.version is distinct from old.version
     or new.payload_sha256 is distinct from old.payload_sha256 or new.payload_bytes is distinct from old.payload_bytes
     or new.item_count is distinct from old.item_count or new.searched_at is distinct from old.searched_at
     or new.label is distinct from old.label or new.created_at is distinct from old.created_at
     or new.created_by is distinct from old.created_by then
    raise exception 'dataset content is immutable' using errcode = '23514';
  end if;
  if new.import_id is not null and new.import_id is distinct from old.import_id then      -- may only be cleared (ON DELETE SET NULL)
    raise exception 'dataset content is immutable' using errcode = '23514';
  end if;
  if new.payload is distinct from old.payload then
    raise exception 'dataset content is immutable' using errcode = '23514';
  end if;

  if new.status is distinct from old.status then
    if not ((old.status = 'candidate' and new.status in ('active', 'archived'))
         or (old.status = 'active'    and new.status = 'archived')
         or (old.status = 'archived'  and new.status = 'active')) then
      raise exception 'dataset status cannot change from % to %', old.status, new.status using errcode = '23514';
    end if;
    if new.status = 'active' then
      new.activated_at := now(); new.activated_by := auth.uid(); new.archived_at := null; new.archived_by := null;
    else
      new.archived_at := now(); new.archived_by := auth.uid();
    end if;
    if old.status = 'active' or new.status = 'active' then
      perform public._unified_bump_library_version();                  -- what users can see changed
    end if;
  else
    new.activated_at := old.activated_at; new.activated_by := old.activated_by;      -- lifecycle columns are not set by hand
    new.archived_at  := old.archived_at;  new.archived_by  := old.archived_by;
  end if;
  return new;
end $$;

drop trigger if exists unified_datasets_guard on public.unified_datasets;
create trigger unified_datasets_guard before insert or update or delete on public.unified_datasets
  for each row execute function public._unified_datasets_guard();

-- ====================================================================== F. assets belong to the active dataset
alter table public.unified_assets drop column if exists last_upload_id;           -- old merge provenance
alter table public.unified_assets add column if not exists dataset_id bigint;     -- empty table (data-safety stop above), so NOT NULL is safe
do $$ begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.unified_assets'::regclass and conname = 'unified_assets_dataset_fk') then
    alter table public.unified_assets add constraint unified_assets_dataset_fk
      foreign key (dataset_id, creator_id) references public.unified_datasets (id, creator_id);      -- the asset's contributor = the dataset's contributor; no cascade
  end if;
end $$;
alter table public.unified_assets alter column dataset_id set not null;
create index if not exists unified_assets_dataset on public.unified_assets (dataset_id);             -- archive = find / delete the assets of one dataset

create or replace function public._unified_assets_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.unified_datasets d where d.id = new.dataset_id and d.status = 'active') then
    raise exception 'library assets can only belong to an active dataset' using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists unified_assets_guard on public.unified_assets;
create trigger unified_assets_guard before insert or update of dataset_id, creator_id on public.unified_assets
  for each row execute function public._unified_assets_guard();

-- ====================================================================== G. download history survives archiving
-- 0039 made unified_asset_snapshots.asset_id a foreign key with ON DELETE CASCADE; archiving deletes assets, which would erase the history. Drop that key
-- (asset_id stays a plain column; the one-per-asset-per-UTC-day unique index stays). Orphan rows of a contributor that is deleted for good are Part 13's job.
do $$ declare r record;
begin
  for r in select c.conname from pg_constraint c
            where c.conrelid = 'public.unified_asset_snapshots'::regclass and c.contype = 'f' and c.confrelid = 'public.unified_assets'::regclass loop
    execute format('alter table public.unified_asset_snapshots drop constraint %I', r.conname);
  end loop;
end $$;

-- ====================================================================== H. security: closed by default
alter table public.unified_datasets      enable row level security;
alter table public.unified_library_state enable row level security;
revoke all on public.unified_datasets, public.unified_library_state from public, anon, authenticated;
revoke all on sequence public.unified_datasets_id_seq from public, anon, authenticated;

-- Supabase grants EXECUTE on new functions to anon / authenticated by default: take it back everywhere, then grant only what is meant.
revoke all on function
  public._unified_bump_library_version(), public._unified_library_version(),
  public._unified_datasets_guard(), public._unified_assets_guard(), public._unified_uploads_guard(),
  public.admin_unified_get_settings(), public.admin_unified_set_settings(integer, integer, text[])
  from public, anon, authenticated;
grant execute on function
  public.admin_unified_get_settings(), public.admin_unified_set_settings(integer, integer, text[])
  to authenticated;                                    -- admin_* refuse non-admins inside (_require_admin); the internal helpers and triggers stay closed

commit;
