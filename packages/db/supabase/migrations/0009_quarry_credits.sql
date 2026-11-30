-- Quarry credits: reserve an amount up front when a plan is approved, settle when the run ends (refund the unused part).
-- Beside, not replacing, reserve_message_quota / refund_message_quota. Same rules: one row lock on org_billing, so two
-- jobs approved at once can never both take the last credits; keyed by job, so a retried call never charges twice.

create table quarry_credit_charges (
  job_id uuid primary key references quarry_jobs(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  reserved integer not null check (reserved > 0),
  -- false for an unlimited organization: nothing was taken from the balance, so nothing is refunded to it.
  from_balance boolean not null,
  used integer,
  refunded integer,
  settled_at timestamptz,
  created_at timestamptz not null default now()
);
create index quarry_credit_charges_org_idx on quarry_credit_charges (org_id, created_at);
alter table quarry_credit_charges enable row level security;
-- Members may see their own organization's charges; only the service role writes.
create policy quarry_credit_charges_read on quarry_credit_charges for select to authenticated
  using (exists (select 1 from memberships m where m.org_id = quarry_credit_charges.org_id and m.user_id = auth.uid()));

create or replace function reserve_quarry_credits(p_org uuid, p_job uuid, p_amount integer)
returns text
language plpgsql
security definer
set search_path = public as $$
declare b org_billing%rowtype;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'amount must be positive'; end if;
  -- The job must belong to this organization: a wrong pairing must never charge someone else.
  if not exists (select 1 from quarry_jobs j where j.id = p_job and j.org_id = p_org) then raise exception 'job does not belong to this organization'; end if;
  select * into b from org_billing where org_id = p_org for update;
  if not found then return 'ok'; end if;
  if exists (select 1 from quarry_credit_charges where job_id = p_job) then return 'ok'; end if;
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

-- Returns the number of credits given back (0 if nothing to refund or already settled: safe to call twice).
create or replace function settle_quarry_credits(p_job uuid, p_used integer)
returns integer
language plpgsql
security definer
set search_path = public as $$
declare c quarry_credit_charges%rowtype; billed integer; back integer;
begin
  if p_used is null or p_used < 0 then raise exception 'used must be zero or more'; end if;
  select * into c from quarry_credit_charges where job_id = p_job for update;
  if not found then return 0; end if;
  if c.settled_at is not null then return 0; end if;
  perform 1 from org_billing where org_id = c.org_id for update;
  billed := least(p_used, c.reserved);
  back := c.reserved - billed;
  update quarry_credit_charges set used = billed, refunded = back, settled_at = now() where job_id = p_job;
  if c.from_balance and back > 0 then
    update org_billing set balance = balance + back, sent_in_period = greatest(sent_in_period - back, 0), updated_at = now() where org_id = c.org_id;
  end if;
  update quarry_jobs set credits_used = billed where id = p_job;
  return back;
end;
$$;

revoke execute on function reserve_quarry_credits(uuid, uuid, integer) from public, anon, authenticated;
revoke execute on function settle_quarry_credits(uuid, integer) from public, anon, authenticated;
grant execute on function reserve_quarry_credits(uuid, uuid, integer) to service_role;
grant execute on function settle_quarry_credits(uuid, integer) to service_role;

-- The scope triggers are security definer helpers: nobody calls them directly.
revoke execute on function quarry_scope_from_project() from public, anon, authenticated;
revoke execute on function quarry_scope_from_job() from public, anon, authenticated;
revoke execute on function quarry_scope_from_lead() from public, anon, authenticated;
revoke execute on function quarry_job_check() from public, anon, authenticated;
