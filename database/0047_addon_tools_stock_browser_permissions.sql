-- Addon Tools: allow the market.browse and ai.image_prompt permissions (v1.0.5, Stock Browser) in release registration.
-- Run after 0046, then redeploy the addon-tools-publish Edge Function. Safe to run again.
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
           or (e #>> '{}') not in ('ai.image_prompt', 'files.write', 'market.browse', 'storage')
     )
$$;
