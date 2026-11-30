-- Fixes from the security review.
--
-- 1. A reservation that was already settled (for example refunded in full after the run could not be queued) must not make a
--    later approval of the same job "free": asking again starts a NEW reservation and takes the credits again.
-- 2. Schedules are written only by the API (service role), after it has checked the plan's permission, the cap on schedules and
--    the timing. People may still READ their project's schedules. Without this a project writer could write rows directly and skip
--    those checks (and name any user as the person to be alerted).

create or replace function reserve_quarry_credits(p_org uuid, p_job uuid, p_amount integer)
returns text
language plpgsql
security definer
set search_path = public as $$
declare b org_billing%rowtype; c quarry_credit_charges%rowtype;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'amount must be positive'; end if;
  if not exists (select 1 from quarry_jobs j where j.id = p_job and j.org_id = p_org) then raise exception 'job does not belong to this organization'; end if;
  select * into b from org_billing where org_id = p_org for update;
  if not found then return 'ok'; end if;
  select * into c from quarry_credit_charges where job_id = p_job for update;
  if found then
    -- Still open: asking again is a retry and charges nothing more.
    if c.settled_at is null then return 'ok'; end if;
    -- Already settled: that reservation is finished. Start a fresh one below.
    delete from quarry_credit_charges where job_id = p_job;
  end if;
  if b.held then return 'held'; end if;
  if b.period_end <= now() and not b.unlimited then return 'expired'; end if;
  if b.unlimited then
    insert into quarry_credit_charges (job_id, org_id, reserved, from_balance) values (p_job, p_org, p_amount, false);
  else
    if b.balance < p_amount then return 'exhausted'; end if;
    insert into quarry_credit_charges (job_id, org_id, reserved, from_balance) values (p_job, p_org, p_amount, true);
    update org_billing set balance = balance - p_amount, sent_in_period = sent_in_period + p_amount, updated_at = now() where org_id = p_org;
  end if;
  update quarry_jobs set credits_reserved = p_amount where id = p_job;
  return 'ok';
end;
$$;

revoke execute on function reserve_quarry_credits(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function reserve_quarry_credits(uuid, uuid, integer) to service_role;

drop policy quarry_schedules_write on quarry_schedules;
