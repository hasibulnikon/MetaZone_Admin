-- MetaZone V8 Part 10: page access row for the Add-on page (R6, D9) + new page names (R7, D10). NEW file: runs on a live database as a plain
-- additive, re-runnable file (after V8_00_REMOVE_OLD.sql), and is entry 0039 of the clean list.
--   1. page_flags row 'addon_tools' (label 'Add-on'): master switch ON, Free OFF, Premium ON, shown in the sidebar, sort_order 75 (after Tracker).
--      ON CONFLICT DO NOTHING: if you already created or changed it by hand, it is not touched. Free OFF means a Free account loses the Add-on page
--      (intended, D9); change it in Admin -> Pages.
--   2. labels: meta -> Generate (Metadata), prompt -> Generate (Prompt), p2p -> Prompt Tool, automation -> Batch Generation, tracker -> Adobe Tracker.
--      Only the label column changes; switches, plan access, user overrides and order are not touched. 'embed' (Embed) is unchanged.
--   p2p_niche is a section of the Prompt page with no page_flags row, so there is nothing to rename.
-- Each real change writes one control_audit row (action page_add / page_label), so Admin -> Pages "Recent changes" shows it.
begin;

do $$ begin
  if to_regclass('public.page_flags') is null or to_regprocedure('public._audit(text,text,jsonb)') is null then
    raise exception '0039 needs the page-access migrations (page_flags, _audit): run the earlier migrations first';
  end if;
end $$;

with ins as (
  insert into public.page_flags(page_key, label, enabled, enabled_free, enabled_premium, locked, sort_order, kind, nav_visible)
  values ('addon_tools', 'Add-on', true, false, true, false, 75, 'page', true)
  on conflict (page_key) do nothing
  returning page_key
)
select public._audit('page_add', ins.page_key, jsonb_build_object('migration', '0039', 'enabled', true, 'enabled_free', false, 'enabled_premium', true))
  from ins;

with want(page_key, label) as (values
  ('meta', 'Generate (Metadata)'), ('prompt', 'Generate (Prompt)'), ('p2p', 'Prompt Tool'),
  ('automation', 'Batch Generation'), ('tracker', 'Adobe Tracker')),
upd as (
  update public.page_flags f set label = w.label, updated_at = now()
    from want w where f.page_key = w.page_key and f.label is distinct from w.label
  returning f.page_key, f.label
)
select public._audit('page_label', upd.page_key, jsonb_build_object('migration', '0039', 'label', upd.label)) from upd;

commit;
