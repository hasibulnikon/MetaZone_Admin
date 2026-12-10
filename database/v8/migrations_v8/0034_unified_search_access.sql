-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0044. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- 0044 (v1.0.1, Unified Search Part 10): ACCESS CONTROL. Run AFTER 0043 (needs 0042; the permission pattern is that of 0035-0038, which are NOT required to be used).
-- Forward-only, idempotent (create if not exists / create or replace), ONE transaction. NOT applied to any database and NOT executed against any PostgreSQL.
-- The identical file lives in MetaZone_App/supabase/migrations/ and MetaZone_Admin/database/. Migrations 0039-0043 are untouched.
--
-- WHAT THIS IS. Who may READ the central Unified Search library (the user-facing page and its read RPCs come in Parts 11 / 12). It is a "special permission"
-- modelled on Developer Options (0035-0038): a GLOBAL switch, Free / Premium switches, a PERSONAL ON / OFF per user (now with an optional expiry), and a user
-- REQUEST flow (one pending request, 24 h cool-down) that the admin approves or declines. It is independent of Premium: a Free user can be allowed. It gives no
-- right over datasets, imports or settings: those stay admin-only (0042 / 0043). Nothing here returns library data.
--
-- THE RULE (one place: _unified_access_reason / _unified_allowed). reason:
--   'not_signed_in' no user                                              -> NOT allowed
--   'global_off'    the global switch is OFF                             -> NOT allowed, whatever the user's own decision or plan says (a personal ON cannot bypass it)
--   'override_on'   global ON and an ACTIVE personal decision is ON      -> allowed
--   'override_off'  global ON and an ACTIVE personal decision is OFF     -> NOT allowed (beats the plan switch)
--   'plan_on'       global ON, no active personal decision, plan switch ON  -> allowed  (plan = mz_plan(user): 'premium' uses allow_premium, otherwise allow_free)
--   'plan_off'      global ON, no active personal decision, plan switch OFF -> NOT allowed
--   A personal decision is ACTIVE when it has no expiry or its expires_at is still in the future. An EXPIRED decision (ON or OFF) is simply ignored: the plan switch
--   decides again. The row stays until an admin replaces or removes it (the Admin screen shows it as expired). Seeded with the global switch OFF: after this
--   migration NOBODY is allowed until an admin turns the global switch ON (fail closed). There is deliberately NO automatic admin bypass (as in 0036): an admin who
--   wants to see the page gives themselves a personal ON.
--
-- TABLES (all closed to every client role: RLS on, no policy, no grant; only the functions below touch them)
--   unified_access_settings   ONE row (id = true): enabled, allow_free, allow_premium, updated_at, updated_by.
--   unified_access_overrides  one row per user with a personal decision: enabled, expires_at (NULL = no expiry), note (<= 200), updated_at, updated_by.
--   unified_access_requests   id, user_id, status pending | approved | declined, message (<= 500), created_at, decided_at, decided_by. decided_at is NULL exactly while
--                             pending; a partial unique index allows ONE pending request per user (also under concurrency).
--
-- FUNCTIONS
--   internal (no grants): _unified_access_reason(user), _unified_allowed(user), _unified_require_access() [for every Part 11 user read RPC: returns the caller's id or
--     raises 'unified search access required' (42501)], _unified_access_user_json(user), _unified_access_request_json(row), _unified_access_request_admin_json(row),
--     _unified_access_gate(user).
--   user (authenticated; the CALLER only, no user-id argument anywhere):
--     unified_my_access()               {allowed, reason, expires_at, can_request, code, retry_after, request}: the permission state for the app. Own data only.
--     unified_request_access(p_message) submit a request for the caller. Expected refusals come back as {ok:false, code ...}: already_allowed, pending, cooldown,
--                                       message_too_long. A request is accepted even while the global switch is OFF (the admin decides). It NEVER grants anything.
--   admin (authenticated, every one calls _require_admin() first, security definer, fixed search_path):
--     admin_unified_access_get_settings(), admin_unified_access_set_settings(enabled, allow_free, allow_premium)   NULL = unchanged; audited.
--     admin_unified_access_search_users(search, limit, offset)   users (e-mail / nickname contains, or an exact user id) with plan, effective state, reason, personal decision.
--     admin_unified_access_list_overrides(limit, offset)         every user with a personal decision (active or expired).
--     admin_unified_access_set_user(user, enabled, expires_at, note)   true = personal ON, false = personal OFF, NULL = REMOVE the decision. expires_at must be in the
--                                                                future (ignored when removing). Only an actual change is audited.
--     admin_unified_access_list_requests(status, limit), admin_unified_access_request_summary()   pending first (oldest first); summary = the "new request" notice.
--     admin_unified_access_decide_request(request_id, decision, expires_at)   'approved' | 'declined', ONE transaction, same rules as 0038 (see below).
--   DECIDE (as 0038): per-user advisory lock (the same key the submit takes) + FOR UPDATE; only a still-pending request can be decided ({ok:false, code:'already_decided'});
--     an approval is refused ({ok:false, code:'personal_off'}) while the user has an ACTIVE personal OFF (an explicit block is never silently overwritten); otherwise it
--     grants through admin_unified_access_set_user(user, true, expires_at) = a personal ON. A decline writes the decision only. If anything fails the call rolls back.
--     The answer carries allowed_now / reason AFTER the decision: approving while the global switch is OFF is recorded, but allowed_now stays false ('global_off').
--
-- AUDIT. control_audit via _audit(): unified_access_settings_set, unified_access_user_set, unified_access_request_decided (ids, booleans, expiry; never the message text).
--
-- NOT VERIFIED (nothing was run; all for T2): that this file parses; `select ... into` of composite rows with `found`; the partial unique index under concurrency; the
-- ordering of list_requests; ilike with escape; the whole request / approve / decline / expiry flow; the privilege audit (only the intended grants).

begin;

do $$ begin
  if to_regprocedure('public._require_admin()') is null
     or to_regprocedure('public._require_user()') is null
     or to_regprocedure('public._audit(text, text, jsonb)') is null
     or to_regprocedure('public.mz_plan(uuid)') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.unified_datasets') is null then
    raise exception '0044 needs 0001, 0008, 0013 and 0042-0043 (Unified Search datasets): run the earlier migrations first';
  end if;
end $$;

-- ====================================================================== A. tables (closed)
create table if not exists public.unified_access_settings (
  id            boolean primary key default true check (id),            -- exactly one row can exist
  enabled       boolean not null default false,                         -- GLOBAL switch: OFF = nobody
  allow_free    boolean not null default false,
  allow_premium boolean not null default false,
  updated_at    timestamptz not null default now(),
  updated_by    uuid
);
insert into public.unified_access_settings (id) values (true) on conflict (id) do nothing;

create table if not exists public.unified_access_overrides (
  user_id    uuid primary key references public.profiles(id) on delete cascade,
  enabled    boolean not null,                                          -- a row is a decision: true = personal ON, false = personal OFF
  expires_at timestamptz,                                               -- NULL = no expiry; an expired decision is ignored by the rule
  note       text check (note is null or char_length(note) <= 200),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
create index if not exists unified_access_overrides_updated_idx on public.unified_access_overrides (updated_at desc);

create table if not exists public.unified_access_requests (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.profiles(id) on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  message    text check (message is null or char_length(message) <= 500),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid,
  check ((status = 'pending') = (decided_at is null))
);
create unique index if not exists unified_access_requests_one_pending on public.unified_access_requests (user_id) where status = 'pending';
create index if not exists unified_access_requests_user_idx on public.unified_access_requests (user_id, created_at desc);
create index if not exists unified_access_requests_pending_idx on public.unified_access_requests (created_at) where status = 'pending';

alter table public.unified_access_settings  enable row level security;
alter table public.unified_access_overrides enable row level security;
alter table public.unified_access_requests  enable row level security;
revoke all on public.unified_access_settings, public.unified_access_overrides, public.unified_access_requests from public, anon, authenticated;   -- no policy + no grant = no direct access

-- ====================================================================== B. the one rule (internal)
create or replace function public._unified_access_reason(p_user uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when p_user is null then 'not_signed_in'
    when s.id is null or s.enabled is not true then 'global_off'
    when o.user_id is not null and o.enabled then 'override_on'
    when o.user_id is not null then 'override_off'
    when public.mz_plan(p_user) = 'premium' then case when s.allow_premium then 'plan_on' else 'plan_off' end
    else case when s.allow_free then 'plan_on' else 'plan_off' end
  end
  from (select 1) x
  left join public.unified_access_settings s on s.id
  left join public.unified_access_overrides o on o.user_id = p_user and (o.expires_at is null or o.expires_at > now())
$$;

create or replace function public._unified_allowed(p_user uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public._unified_access_reason(p_user) in ('override_on', 'plan_on')
$$;

-- For EVERY user read RPC of Part 11: first line `uid := public._unified_require_access();`. Not signed in: 'not authenticated'; not allowed: 42501.
create or replace function public._unified_require_access() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public._require_user();
begin
  if not public._unified_allowed(uid) then
    raise exception 'unified search access required' using errcode = '42501';
  end if;
  return uid;
end $$;

-- ====================================================================== C. internal JSON shapes and the request gate
-- One user as the Admin screen shows them: identity, plan, effective state and the personal decision (active, or expired).
create or replace function public._unified_access_user_json(p_user uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'user_id', p.id, 'email', p.email, 'nickname', p.nickname, 'plan', public.mz_plan(p.id),
    'allowed', public._unified_allowed(p.id), 'reason', public._unified_access_reason(p.id),
    'override', case when o.user_id is not null and (o.expires_at is null or o.expires_at > now()) then o.enabled end,
    'override_expires_at', o.expires_at,
    'override_expired', o.user_id is not null and o.expires_at is not null and o.expires_at <= now(),
    'override_note', o.note, 'override_updated_at', o.updated_at,
    'request_pending', exists (select 1 from public.unified_access_requests r where r.user_id = p.id and r.status = 'pending'))
  from public.profiles p left join public.unified_access_overrides o on o.user_id = p.id
  where p.id = p_user
$$;

-- What a USER may see of a request (never the admin's id).
create or replace function public._unified_access_request_json(r public.unified_access_requests) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select case when r.id is null then null
    else jsonb_build_object('status', r.status, 'message', r.message, 'created_at', r.created_at, 'decided_at', r.decided_at) end
$$;

create or replace function public._unified_access_request_admin_json(r public.unified_access_requests) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select case when r.id is null then null else jsonb_build_object(
    'id', r.id, 'user_id', r.user_id, 'email', p.email, 'nickname', p.nickname, 'plan', public.mz_plan(r.user_id),
    'status', r.status, 'message', r.message, 'created_at', r.created_at, 'decided_at', r.decided_at,
    'decided_by_email', (select d.email from public.profiles d where d.id = r.decided_by),
    'allowed_now', public._unified_allowed(r.user_id), 'reason', public._unified_access_reason(r.user_id)) end
  from (select 1) x left join public.profiles p on p.id = r.user_id
$$;

-- {can_request, code, retry_after}. The ONLY place that decides whether a new request may be created.
create or replace function public._unified_access_gate(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare r public.unified_access_requests; v_until timestamptz;
begin
  if public._unified_allowed(p_user) then
    return jsonb_build_object('can_request', false, 'code', 'already_allowed', 'retry_after', null);
  end if;
  select * into r from public.unified_access_requests x where x.user_id = p_user order by x.created_at desc, x.id limit 1;
  if r.id is not null and r.status = 'pending' then
    return jsonb_build_object('can_request', false, 'code', 'pending', 'retry_after', null);
  end if;
  if r.id is not null then
    v_until := coalesce(r.decided_at, r.created_at) + interval '24 hours';
    if v_until > now() then
      return jsonb_build_object('can_request', false, 'code', 'cooldown', 'retry_after', v_until);
    end if;
  end if;
  return jsonb_build_object('can_request', true, 'code', 'ok', 'retry_after', null);
end $$;

-- ====================================================================== D. user RPCs (the caller's own data only)
create or replace function public.unified_my_access() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public._require_user(); g jsonb; r public.unified_access_requests; v_exp timestamptz;
begin
  select * into r from public.unified_access_requests x where x.user_id = uid order by x.created_at desc, x.id limit 1;
  g := public._unified_access_gate(uid);
  select o.expires_at into v_exp from public.unified_access_overrides o
   where o.user_id = uid and o.enabled and (o.expires_at is null or o.expires_at > now());
  return jsonb_build_object('allowed', public._unified_allowed(uid), 'reason', public._unified_access_reason(uid),
    'expires_at', case when public._unified_access_reason(uid) = 'override_on' then v_exp end,
    'can_request', (g ->> 'can_request')::boolean, 'code', g ->> 'code', 'retry_after', g -> 'retry_after',
    'request', public._unified_access_request_json(r));
end $$;

create or replace function public.unified_request_access(p_message text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := public._require_user(); v_msg text; g jsonb; r public.unified_access_requests;
begin
  v_msg := nullif(btrim(coalesce(p_message, '')), '');
  if v_msg is not null and char_length(v_msg) > 500 then return jsonb_build_object('ok', false, 'created', false, 'code', 'message_too_long'); end if;
  perform pg_advisory_xact_lock(hashtext('mz_unified_access_request:' || uid::text));
  g := public._unified_access_gate(uid);
  if (g ->> 'can_request')::boolean is not true then
    select * into r from public.unified_access_requests x where x.user_id = uid order by x.created_at desc, x.id limit 1;
    return jsonb_build_object('ok', false, 'created', false, 'code', g ->> 'code', 'retry_after', g -> 'retry_after', 'request', public._unified_access_request_json(r));
  end if;
  begin
    insert into public.unified_access_requests (user_id, message) values (uid, v_msg) returning * into r;          -- user_id is ALWAYS the session's user
  exception when unique_violation then
    select * into r from public.unified_access_requests x where x.user_id = uid order by x.created_at desc, x.id limit 1;
    return jsonb_build_object('ok', false, 'created', false, 'code', 'pending', 'retry_after', null, 'request', public._unified_access_request_json(r));
  end;
  return jsonb_build_object('ok', true, 'created', true, 'code', 'created', 'retry_after', null, 'request', public._unified_access_request_json(r));
end $$;

-- ====================================================================== E. admin: settings
create or replace function public.admin_unified_access_get_settings() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare s public.unified_access_settings; v_email text;
begin
  perform public._require_admin();
  select * into s from public.unified_access_settings x where x.id;
  if s.id is not null then select p.email into v_email from public.profiles p where p.id = s.updated_by; end if;
  return jsonb_build_object('enabled', coalesce(s.enabled, false), 'allow_free', coalesce(s.allow_free, false), 'allow_premium', coalesce(s.allow_premium, false),
    'updated_at', s.updated_at, 'updated_by_email', v_email,
    'overrides_on',      (select count(*) from public.unified_access_overrides o where o.enabled and (o.expires_at is null or o.expires_at > now())),
    'overrides_off',     (select count(*) from public.unified_access_overrides o where not o.enabled and (o.expires_at is null or o.expires_at > now())),
    'overrides_expired', (select count(*) from public.unified_access_overrides o where o.expires_at is not null and o.expires_at <= now()),
    'pending_requests',  (select count(*) from public.unified_access_requests r where r.status = 'pending'));
end $$;

-- NULL = leave unchanged; at least one value is required. Only an actual change is written and audited.
create or replace function public.admin_unified_access_set_settings(p_enabled boolean default null, p_allow_free boolean default null, p_allow_premium boolean default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.unified_access_settings; n public.unified_access_settings; v_changed boolean;
begin
  perform public._require_admin();
  if p_enabled is null and p_allow_free is null and p_allow_premium is null then raise exception 'nothing to change' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('mz_unified_access_settings'));
  insert into public.unified_access_settings (id) values (true) on conflict (id) do nothing;
  select * into o from public.unified_access_settings x where x.id for update;
  update public.unified_access_settings
     set enabled = coalesce(p_enabled, enabled), allow_free = coalesce(p_allow_free, allow_free), allow_premium = coalesce(p_allow_premium, allow_premium),
         updated_at = now(), updated_by = auth.uid()
   where id returning * into n;
  v_changed := (n.enabled, n.allow_free, n.allow_premium) is distinct from (o.enabled, o.allow_free, o.allow_premium);
  if v_changed then
    perform public._audit('unified_access_settings_set', 'unified_access', jsonb_build_object(
      'enabled', n.enabled, 'allow_free', n.allow_free, 'allow_premium', n.allow_premium,
      'was_enabled', o.enabled, 'was_allow_free', o.allow_free, 'was_allow_premium', o.allow_premium));
  end if;
  return jsonb_build_object('enabled', n.enabled, 'allow_free', n.allow_free, 'allow_premium', n.allow_premium, 'updated_at', n.updated_at, 'changed', v_changed);
end $$;

-- ====================================================================== F. admin: users and personal decisions
create or replace function public.admin_unified_access_search_users(p_search text default null, p_limit integer default 25, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_lim integer := least(greatest(coalesce(p_limit, 25), 1), 100); v_off integer := greatest(coalesce(p_offset, 0), 0);
        v_q text := nullif(btrim(coalesce(p_search, '')), ''); v_id uuid; v_total integer; v_rows jsonb;
begin
  perform public._require_admin();
  if v_q is not null and v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v_id := v_q::uuid; end if;
  if v_q is not null then v_q := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_'); end if;

  select count(*)::integer into v_total from public.profiles p
   where v_q is null or p.id = v_id or coalesce(p.email, '') ilike '%' || v_q || '%' escape '\' or coalesce(p.nickname, '') ilike '%' || v_q || '%' escape '\';

  select coalesce(jsonb_agg(public._unified_access_user_json(x.id) order by x.email nulls last, x.id), '[]'::jsonb) into v_rows
    from (select p.id, p.email from public.profiles p
           where v_q is null or p.id = v_id or coalesce(p.email, '') ilike '%' || v_q || '%' escape '\' or coalesce(p.nickname, '') ilike '%' || v_q || '%' escape '\'
           order by p.email nulls last, p.id limit v_lim offset v_off) x;

  return jsonb_build_object('total', v_total, 'limit', v_lim, 'offset', v_off, 'rows', v_rows);
end $$;

-- Everybody with a personal decision, newest change first (active and expired ones).
create or replace function public.admin_unified_access_list_overrides(p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_lim integer := least(greatest(coalesce(p_limit, 50), 1), 200); v_off integer := greatest(coalesce(p_offset, 0), 0); v_total integer; v_rows jsonb;
begin
  perform public._require_admin();
  select count(*)::integer into v_total from public.unified_access_overrides;
  select coalesce(jsonb_agg(public._unified_access_user_json(x.user_id) order by x.updated_at desc, x.user_id), '[]'::jsonb) into v_rows
    from (select o.user_id, o.updated_at from public.unified_access_overrides o order by o.updated_at desc, o.user_id limit v_lim offset v_off) x;
  return jsonb_build_object('total', v_total, 'limit', v_lim, 'offset', v_off, 'rows', v_rows);
end $$;

-- true = personal ON, false = personal OFF, NULL = remove the personal decision (the plan switch decides again).
create or replace function public.admin_unified_access_set_user(p_user uuid, p_enabled boolean, p_expires_at timestamptz default null, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.unified_access_overrides; v_had boolean; v_note text; v_exp timestamptz; v_changed boolean;
begin
  perform public._require_admin();
  if p_user is null or not exists (select 1 from public.profiles where id = p_user) then raise exception 'unknown user' using errcode = '22023'; end if;
  v_note := left(nullif(btrim(coalesce(p_note, '')), ''), 200);
  v_exp  := case when p_enabled is null then null else p_expires_at end;
  if v_exp is not null and v_exp <= now() then raise exception 'the expiry must be in the future' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('mz_unified_access:' || p_user::text));
  select * into o from public.unified_access_overrides x where x.user_id = p_user;
  v_had := found;
  if p_enabled is null then
    delete from public.unified_access_overrides where user_id = p_user;
    v_changed := v_had;
  else
    insert into public.unified_access_overrides (user_id, enabled, expires_at, note, updated_by) values (p_user, p_enabled, v_exp, v_note, auth.uid())
    on conflict (user_id) do update set enabled = excluded.enabled, expires_at = excluded.expires_at, note = excluded.note, updated_at = now(), updated_by = auth.uid();
    v_changed := not v_had or o.enabled is distinct from p_enabled or o.expires_at is distinct from v_exp or o.note is distinct from v_note;
  end if;
  if v_changed then
    perform public._audit('unified_access_user_set', 'unified_access:user:' || p_user::text, jsonb_build_object(
      'user_id', p_user, 'enabled', p_enabled, 'expires_at', v_exp, 'removed', p_enabled is null,
      'was_enabled', case when v_had then o.enabled end, 'was_expires_at', case when v_had then o.expires_at end));
  end if;
  return public._unified_access_user_json(p_user) || jsonb_build_object('ok', true, 'changed', v_changed);
end $$;

-- ====================================================================== G. admin: requests
-- p_status NULL = all, or 'pending' | 'approved' | 'declined'. Pending first (oldest first, so nothing waits forever), then decided (newest first).
create or replace function public.admin_unified_access_list_requests(p_status text default null, p_limit integer default 100) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  if p_status is not null and p_status not in ('pending', 'approved', 'declined') then raise exception 'invalid status filter' using errcode = '22023'; end if;
  if p_limit is null or p_limit < 1 or p_limit > 200 then raise exception 'limit must be 1-200' using errcode = '22023'; end if;
  return coalesce((
    select jsonb_agg(public._unified_access_request_admin_json(q.rq) order by q.ord)
      from (select w.rq, w.ord
              from (select r as rq,
                           row_number() over (order by (r.status = 'pending') desc, case when r.status = 'pending' then r.created_at end asc, r.decided_at desc nulls last, r.id) as ord
                      from public.unified_access_requests r
                     where p_status is null or r.status = p_status) w
             order by w.ord limit p_limit) q), '[]'::jsonb);
end $$;

-- The notification is derived from the pending rows: one notice per request, it disappears when the request is decided. No e-mail / push.
create or replace function public.admin_unified_access_request_summary() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  return jsonb_build_object(
    'pending_count', (select count(*) from public.unified_access_requests where status = 'pending'),
    'newest', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'user_id', n.user_id, 'email', p.email, 'created_at', n.created_at) order by n.created_at desc, n.id)
                          from (select r.* from public.unified_access_requests r where r.status = 'pending' order by r.created_at desc, r.id limit 5) n
                          left join public.profiles p on p.id = n.user_id), '[]'::jsonb));
end $$;

create or replace function public.admin_unified_access_decide_request(p_request_id uuid, p_decision text, p_expires_at timestamptz default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid; r public.unified_access_requests; g jsonb; v_before text; v_grant boolean := false;
begin
  perform public._require_admin();
  if p_request_id is null then raise exception 'choose a request' using errcode = '22023'; end if;
  if p_decision is null or p_decision not in ('approved', 'declined') then raise exception 'decision must be approved or declined' using errcode = '22023'; end if;
  select x.user_id into v_user from public.unified_access_requests x where x.id = p_request_id;
  if v_user is null then return jsonb_build_object('ok', false, 'code', 'not_found', 'request', null); end if;
  -- same advisory key as unified_request_access, THEN the row lock: a concurrent decision waits here and then sees the new status
  perform pg_advisory_xact_lock(hashtext('mz_unified_access_request:' || v_user::text));
  select * into r from public.unified_access_requests x where x.id = p_request_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found', 'request', null); end if;
  if r.status <> 'pending' then
    return jsonb_build_object('ok', false, 'code', 'already_decided', 'request', public._unified_access_request_admin_json(r),
                              'allowed_now', public._unified_allowed(r.user_id), 'reason', public._unified_access_reason(r.user_id));
  end if;
  v_before := public._unified_access_reason(r.user_id);
  if p_decision = 'approved' then
    if v_before = 'override_off' then       -- an explicit, still active personal block is never silently replaced; nothing has been written yet
      return jsonb_build_object('ok', false, 'code', 'personal_off', 'request', public._unified_access_request_admin_json(r), 'allowed_now', false, 'reason', v_before);
    end if;
    g := public.admin_unified_access_set_user(r.user_id, true, p_expires_at, 'access request approved');     -- the ONLY way access is granted here (admin check, lock, audit)
    if g is null or g ->> 'override' is distinct from 'true' then raise exception 'the access grant was not confirmed; nothing was changed'; end if;
    v_grant := true;
  end if;
  update public.unified_access_requests set status = p_decision, decided_at = now(), decided_by = auth.uid()
   where id = r.id and status = 'pending' returning * into r;
  if not found then raise exception 'the request changed while deciding; nothing was changed'; end if;
  perform public._audit('unified_access_request_decided', 'unified_access:request:' || r.id::text, jsonb_build_object(
    'request_id', r.id, 'user_id', r.user_id, 'decision', p_decision, 'granted', v_grant, 'expires_at', case when v_grant then p_expires_at end,
    'allowed_now', public._unified_allowed(r.user_id), 'reason', public._unified_access_reason(r.user_id), 'was_reason', v_before));
  return jsonb_build_object('ok', true, 'code', p_decision, 'granted', v_grant, 'request', public._unified_access_request_admin_json(r),
                            'allowed_now', public._unified_allowed(r.user_id), 'reason', public._unified_access_reason(r.user_id));
end $$;

-- ====================================================================== H. privileges: closed by default, then only the intended surface
revoke all on function
  public._unified_access_reason(uuid), public._unified_allowed(uuid), public._unified_require_access(),
  public._unified_access_user_json(uuid), public._unified_access_request_json(public.unified_access_requests),
  public._unified_access_request_admin_json(public.unified_access_requests), public._unified_access_gate(uuid),
  public.unified_my_access(), public.unified_request_access(text),
  public.admin_unified_access_get_settings(), public.admin_unified_access_set_settings(boolean, boolean, boolean),
  public.admin_unified_access_search_users(text, integer, integer), public.admin_unified_access_list_overrides(integer, integer),
  public.admin_unified_access_set_user(uuid, boolean, timestamptz, text),
  public.admin_unified_access_list_requests(text, integer), public.admin_unified_access_request_summary(),
  public.admin_unified_access_decide_request(uuid, text, timestamptz)
  from public, anon, authenticated;

grant execute on function
  public.unified_my_access(), public.unified_request_access(text),
  public.admin_unified_access_get_settings(), public.admin_unified_access_set_settings(boolean, boolean, boolean),
  public.admin_unified_access_search_users(text, integer, integer), public.admin_unified_access_list_overrides(integer, integer),
  public.admin_unified_access_set_user(uuid, boolean, timestamptz, text),
  public.admin_unified_access_list_requests(text, integer), public.admin_unified_access_request_summary(),
  public.admin_unified_access_decide_request(uuid, text, timestamptz)
  to authenticated;               -- admin_* refuse non-admins inside (_require_admin); unified_my_access / unified_request_access act on the caller only; the _unified_* helpers stay closed

commit;
