-- MetaZone V8 clean migration list. Copied unchanged.
-- Built from old migration 0047. Old add-on system, Upcoming Features, API Provider Announcements and their bookkeeping are not part of this list.

-- Addon Tools: allow the already-implemented files.write capability in release registration.
-- Keep this database-side allowlist in sync with manifest.py and the Edge Function validators.
create or replace function public._addon_tools_permissions_ok(p jsonb) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select p is not null
     and jsonb_typeof(p) = 'array'
     and jsonb_array_length(p) <= 16
     and not exists (
       select 1
         from jsonb_array_elements(p) e
        where jsonb_typeof(e) <> 'string'
           or (e #>> '{}') not in ('files.write', 'storage')
     )
$$;
