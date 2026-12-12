-- 0044 (v1.0.2 Part 6A): APPROVE ALL candidate datasets (server side). Run AFTER 0043 (needs 0033). Re-runnable (create or replace), one transaction.
-- ONE new admin-only function, no table / column / policy change. 0033 is untouched. The Admin button that calls it is Part 6B.
--
--   admin_unified_dataset_approve_all(p_ids bigint[] default null, p_note text default null) returns jsonb
--
-- WHAT IT DOES. Approves candidate datasets one after the other with EXACTLY the single-approve logic: it calls the same internal function
-- (_unified_activate_internal) that admin_unified_dataset_approve calls. So each approve is a REPLACEMENT (the previous active dataset of that contributor is archived and
-- its assets removed, in the same step), never an additive merge, and the same collision check applies.
--   p_ids   NULL  = every dataset that is a candidate right now.
--           array = only those ids (the Admin passes the ids its confirmation dialog listed, so a candidate imported a second later is NOT approved by surprise).
--                   An id that is not a candidate (active / archived / unknown) is NOT approved: it comes back in `failed`. Duplicates and NULL entries are ignored.
--                   At most 500 ids. An empty array approves nothing.
--   p_note  optional, stored on each approved dataset exactly like the single approve (trimmed, 500 characters).
--   ORDER   oldest candidate first (created_at, id). It matters: two candidates of DIFFERENT contributors can hold the same asset id; the first one wins, the other is
--           refused with `collision`. The answer says `order: 'oldest_first'`.
--   LIMIT   at most 500 candidates per call when p_ids is NULL; `has_more` is true when more candidates were left. (There is at most one candidate per contributor.)
--
-- ONE FAILURE DOES NOT STOP THE REST. Expected refusals RETURN from the internal function ({ok:false, code}); an unexpected error RAISES. Each candidate therefore runs in its
-- own BEGIN ... EXCEPTION sub-block: a raise rolls back ONLY that candidate (nothing of it stays) and the loop goes on. The audit rows of the others are kept.
--
-- LOCK. pg_advisory_xact_lock(hashtext('mz_unified_datasets')) is taken ONCE, first thing after the admin check (the same lock every other writer takes), so no import /
-- approve / archive / restore can interleave. A second Approve All click waits for the first and then finds nothing left to approve (approved 0).
--
-- ANSWER   {ok:true, approved:N, approved_ids:[...], failed:[{id, code, reason}], requested:N, order:'oldest_first', has_more:boolean, library_version}
--   failed[].code: not_found | not_a_candidate | collision | error ; reason is a short plain sentence (for `error` the first 200 characters of the database message).
--   Other answers: {ok:false, code:'too_many_ids', limit:500}. Non-admins are refused by _require_admin() (an exception, like every admin_* function).
-- AUDIT    per approved dataset the SAME row as the single approve (unified_dataset_approve), plus ONE summary row unified_dataset_approve_all (only when something was
--          requested). Nothing is written when there was nothing to approve.

begin;

do $$ begin
  if to_regprocedure('public._unified_activate_internal(bigint)') is null or to_regprocedure('public.admin_unified_dataset_approve(bigint, text)') is null then
    raise exception '0044 stopped: run 0033 first';
  end if;
end $$;

create or replace function public.admin_unified_dataset_approve_all(p_ids bigint[] default null, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c         record;
  d         public.unified_datasets;
  v_ids     bigint[];
  v_note    text := nullif(left(btrim(coalesce(p_note, '')), 500), '');
  v_act     jsonb;
  v_ok      bigint[] := '{}';
  v_fail    jsonb := '[]'::jsonb;
  v_req     integer := 0;
  v_more    boolean := false;
  v_code    text;
  v_reason  text;
  k_limit   constant integer := 500;
begin
  perform public._require_admin();
  perform pg_advisory_xact_lock(hashtext('mz_unified_datasets'));

  if p_ids is not null then
    select coalesce(array_agg(x.id order by x.created_at nulls last, x.id), '{}'), count(*)::integer into v_ids, v_req
      from (select u.id, ds.created_at
              from (select distinct i as id from unnest(p_ids) as i where i is not null) u
              left join public.unified_datasets ds on ds.id = u.id) x;
    if v_req > k_limit then return jsonb_build_object('ok', false, 'code', 'too_many_ids', 'limit', k_limit); end if;
  else
    select coalesce(array_agg(x.id order by x.created_at, x.id), '{}') into v_ids
      from (select ds.id, ds.created_at from public.unified_datasets ds where ds.status = 'candidate' order by ds.created_at, ds.id limit k_limit) x;
    v_req  := coalesce(array_length(v_ids, 1), 0);
    v_more := exists (select 1 from public.unified_datasets ds where ds.status = 'candidate' and not (ds.id = any (v_ids)));
  end if;

  for c in select u.id from unnest(v_ids) with ordinality as u(id, n) order by u.n loop
    begin                                                                    -- sub-transaction: a raise below undoes ONLY this candidate
      select * into d from public.unified_datasets x where x.id = c.id for update;
      if not found then
        v_fail := v_fail || jsonb_build_object('id', c.id, 'code', 'not_found', 'reason', 'Dataset not found.');
      elsif d.status <> 'candidate' then
        v_fail := v_fail || jsonb_build_object('id', c.id, 'code', 'not_a_candidate', 'reason', 'Not a candidate (status: ' || d.status || '); not approved.');
      else
        v_act := public._unified_activate_internal(c.id);
        if (v_act ->> 'ok')::boolean is true then
          if v_note is not null then update public.unified_datasets set note = v_note where id = c.id; end if;
          perform public._audit('unified_dataset_approve', 'unified_dataset:' || c.id,
            jsonb_build_object('creator_id', d.creator_id, 'version', d.version, 'archived_dataset_id', v_act -> 'archived_dataset_id', 'assets', v_act -> 'assets', 'via', 'approve_all'));
          v_ok := v_ok || c.id;
        else
          v_code := coalesce(v_act ->> 'code', 'error');
          v_reason := case v_code
                        when 'collision' then 'Collision: ' || coalesce(v_act ->> 'count', '?') || ' asset id(s) already belong to another contributor''s active dataset; nothing changed.'
                        when 'not_found' then 'Dataset not found.'
                        else 'Refused (' || v_code || '); nothing changed.'
                      end;
          v_fail := v_fail || (jsonb_build_object('id', c.id, 'code', v_code, 'reason', v_reason)       -- parentheses: merge the objects, then append ONE element
                          || case when v_code = 'collision' then jsonb_build_object('count', v_act -> 'count', 'assets', v_act -> 'assets') else '{}'::jsonb end);
        end if;
      end if;
    exception when others then
      v_fail := v_fail || jsonb_build_object('id', c.id, 'code', 'error', 'reason', 'Error: ' || left(sqlerrm, 200) || '; nothing of this dataset was changed.');
    end;
  end loop;

  if v_req > 0 then
    perform public._audit('unified_dataset_approve_all', 'unified_dataset:all',
      jsonb_build_object('requested', v_req, 'approved', coalesce(array_length(v_ok, 1), 0), 'failed', jsonb_array_length(v_fail),
                         'approved_ids', to_jsonb(v_ok), 'by_ids', p_ids is not null, 'has_more', v_more));
  end if;

  return jsonb_build_object('ok', true, 'approved', coalesce(array_length(v_ok, 1), 0), 'approved_ids', to_jsonb(v_ok), 'failed', v_fail,
                            'requested', v_req, 'order', 'oldest_first', 'has_more', v_more, 'library_version', public._unified_library_version());
end $$;

revoke all on function public.admin_unified_dataset_approve_all(bigint[], text) from public, anon, authenticated;
grant execute on function public.admin_unified_dataset_approve_all(bigint[], text) to authenticated;   -- starts with _require_admin()

commit;
