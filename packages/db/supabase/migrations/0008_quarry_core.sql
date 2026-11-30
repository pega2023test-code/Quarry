-- Quarry: briefs, jobs, plans, questions, events, leads, sources, seen leads, schedules, cost ledger, settings, exports.
--
-- Access model
--  * People (authenticated) may READ rows of projects they can read (can_read_project). Almost every write goes through the
--    API with the service role after a permission check, or through the engine (service role). The only writes people may
--    make directly are briefs (insert) and schedules (all), both limited to projects they can write (can_write_project).
--  * org_id / project_id on child tables are NOT trusted from the writer: a trigger copies them from the parent row, so a
--    buggy or hostile caller (including the engine, which bypasses RLS) can never file a row under another organization.

create type quarry_use_case as enum ('company_leads', 'decision_makers', 'buyer_requirements', 'general_research');
create type quarry_job_status as enum (
  'draft', 'understanding', 'awaiting_input', 'planning', 'awaiting_approval',
  'queued', 'running', 'completed', 'partial', 'failed', 'cancelled'
);
create type quarry_settings_scope as enum ('platform', 'plan', 'org', 'project');
create type quarry_export_kind as enum ('csv', 'xlsx', 'webhook');
create type quarry_export_status as enum ('pending', 'ready', 'failed');

-- ---------- tables ----------
create table quarry_briefs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  created_by uuid references auth.users(id) on delete set null,
  text text not null check (char_length(text) between 1 and 8000),
  spec jsonb,
  use_case quarry_use_case,
  created_at timestamptz not null default now()
);
create index quarry_briefs_project_idx on quarry_briefs (project_id, created_at desc);

create table quarry_schedules (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  brief_id uuid not null references quarry_briefs(id) on delete cascade,
  created_by uuid references auth.users(id) on delete set null,
  plan_snapshot jsonb not null,
  -- Either a 5-field cron expression or a number of hours between runs.
  cron text,
  interval_hours integer check (interval_hours between 1 and 8760),
  timezone text not null default 'Asia/Kolkata',
  active boolean not null default true,
  next_run_at timestamptz,
  last_run_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((cron is not null) <> (interval_hours is not null))
);
create index quarry_schedules_due_idx on quarry_schedules (next_run_at) where active;
create index quarry_schedules_project_idx on quarry_schedules (project_id);
create trigger trg_quarry_schedules_updated_at before update on quarry_schedules for each row execute function set_updated_at();

create table quarry_jobs (
  id uuid primary key default gen_random_uuid(),
  brief_id uuid not null references quarry_briefs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  created_by uuid references auth.users(id) on delete set null,
  status quarry_job_status not null default 'draft',
  use_case quarry_use_case,
  -- The brief text this job runs with (a refine changes it without touching the original brief).
  instruction text,
  parent_job_id uuid references quarry_jobs(id) on delete set null,
  schedule_id uuid references quarry_schedules(id) on delete set null,
  current_plan_id uuid,
  -- Budgets and the resolved settings snapshot taken at approval (pages, leads, time, threshold...).
  budgets jsonb not null default '{}'::jsonb,
  settings_snapshot jsonb,
  clarify_round integer not null default 0 check (clarify_round between 0 and 2),
  credits_reserved integer not null default 0 check (credits_reserved >= 0),
  credits_used integer not null default 0 check (credits_used >= 0),
  pages_fetched integer not null default 0,
  leads_found integer not null default 0,
  leads_qualified integer not null default 0,
  stop_reason text,
  error_message text,
  cancel_requested boolean not null default false,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create index quarry_jobs_project_idx on quarry_jobs (project_id, created_at desc);
create index quarry_jobs_org_status_idx on quarry_jobs (org_id, status);
create trigger trg_quarry_jobs_updated_at before update on quarry_jobs for each row execute function set_updated_at();

create table quarry_plans (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  version integer not null check (version >= 1),
  plan jsonb not null,
  estimated_credits integer not null default 0 check (estimated_credits >= 0),
  created_by uuid references auth.users(id) on delete set null,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (job_id, version)
);
alter table quarry_jobs add constraint quarry_jobs_current_plan_fk foreign key (current_plan_id) references quarry_plans(id) on delete set null;

create table quarry_questions (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  round integer not null check (round between 1 and 2),
  question text not null,
  options jsonb,
  answer text,
  answered_by uuid references auth.users(id) on delete set null,
  answered_at timestamptz,
  created_at timestamptz not null default now()
);
create index quarry_questions_job_idx on quarry_questions (job_id, round);

create table quarry_job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  stage text not null,
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  message text not null,
  data jsonb,
  created_at timestamptz not null default now()
);
create index quarry_job_events_job_idx on quarry_job_events (job_id, id);

create table quarry_leads (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  fields jsonb not null default '{}'::jsonb,
  fit_score integer check (fit_score between 0 and 100),
  fit_reason text,
  qualified boolean not null default false,
  fingerprint text not null,
  created_at timestamptz not null default now(),
  unique (job_id, fingerprint)
);
create index quarry_leads_job_idx on quarry_leads (job_id, fit_score desc nulls last);
create index quarry_leads_project_fp_idx on quarry_leads (project_id, fingerprint);

create table quarry_lead_sources (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references quarry_leads(id) on delete cascade,
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  field text not null,
  url text not null,
  evidence text,
  confidence numeric(4,3) check (confidence between 0 and 1)
);
create index quarry_lead_sources_lead_idx on quarry_lead_sources (lead_id);

create table quarry_seen_leads (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  fingerprint text not null,
  first_seen_job_id uuid references quarry_jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (project_id, fingerprint)
);

create table quarry_cost_ledger (
  id bigint generated always as identity primary key,
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  kind text not null check (kind in ('llm_input_tokens', 'llm_output_tokens', 'page_fetch', 'browser_fetch', 'search_call', 'apify_call', 'enrichment_call')),
  provider text,
  units numeric not null check (units >= 0),
  unit_cost numeric not null default 0 check (unit_cost >= 0),
  total numeric not null default 0 check (total >= 0),
  created_at timestamptz not null default now()
);
create index quarry_cost_ledger_job_idx on quarry_cost_ledger (job_id);
create index quarry_cost_ledger_org_idx on quarry_cost_ledger (org_id, created_at);

-- scope_id: null for 'platform', billing_plans.id for 'plan', organizations.id for 'org', projects.id for 'project'.
create table quarry_settings (
  id uuid primary key default gen_random_uuid(),
  scope quarry_settings_scope not null,
  scope_id uuid,
  settings jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  check ((scope = 'platform') = (scope_id is null))
);
create unique index quarry_settings_scope_uq on quarry_settings (scope, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid));
create trigger trg_quarry_settings_updated_at before update on quarry_settings for each row execute function set_updated_at();
insert into quarry_settings (scope, scope_id, settings) values ('platform', null, '{}'::jsonb);

create table quarry_exports (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references quarry_jobs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  kind quarry_export_kind not null,
  status quarry_export_status not null default 'pending',
  -- A webhook export stores its destination host only here, never the full URL or any secret.
  url text,
  row_count integer,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index quarry_exports_job_idx on quarry_exports (job_id);

-- ---------- scope triggers: org_id / project_id always come from the parent ----------
create or replace function quarry_scope_from_project() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  select p.org_id into new.org_id from projects p where p.id = new.project_id;
  if new.org_id is null then raise exception 'project not found'; end if;
  return new;
end $$;

create or replace function quarry_scope_from_job() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  select j.org_id, j.project_id into new.org_id, new.project_id from quarry_jobs j where j.id = new.job_id;
  if new.org_id is null then raise exception 'job not found'; end if;
  return new;
end $$;

create or replace function quarry_scope_from_lead() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  select l.org_id, l.project_id, l.job_id into new.org_id, new.project_id, new.job_id from quarry_leads l where l.id = new.lead_id;
  if new.org_id is null then raise exception 'lead not found'; end if;
  return new;
end $$;

-- A job's brief must belong to the same project.
create or replace function quarry_job_check() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  select p.org_id into new.org_id from projects p where p.id = new.project_id;
  if new.org_id is null then raise exception 'project not found'; end if;
  if not exists (select 1 from quarry_briefs b where b.id = new.brief_id and b.project_id = new.project_id) then
    raise exception 'brief belongs to another project';
  end if;
  return new;
end $$;

create trigger trg_quarry_briefs_scope before insert or update of project_id on quarry_briefs for each row execute function quarry_scope_from_project();
create trigger trg_quarry_schedules_scope before insert or update of project_id on quarry_schedules for each row execute function quarry_scope_from_project();
create trigger trg_quarry_seen_scope before insert or update of project_id on quarry_seen_leads for each row execute function quarry_scope_from_project();
create trigger trg_quarry_jobs_scope before insert or update of project_id, brief_id on quarry_jobs for each row execute function quarry_job_check();
create trigger trg_quarry_plans_scope before insert or update of job_id on quarry_plans for each row execute function quarry_scope_from_job();
create trigger trg_quarry_questions_scope before insert or update of job_id on quarry_questions for each row execute function quarry_scope_from_job();
create trigger trg_quarry_events_scope before insert or update of job_id on quarry_job_events for each row execute function quarry_scope_from_job();
create trigger trg_quarry_leads_scope before insert or update of job_id on quarry_leads for each row execute function quarry_scope_from_job();
create trigger trg_quarry_cost_scope before insert or update of job_id on quarry_cost_ledger for each row execute function quarry_scope_from_job();
create trigger trg_quarry_exports_scope before insert or update of job_id on quarry_exports for each row execute function quarry_scope_from_job();
create trigger trg_quarry_sources_scope before insert or update of lead_id on quarry_lead_sources for each row execute function quarry_scope_from_lead();

-- ---------- row-level security ----------
alter table quarry_briefs enable row level security;
alter table quarry_schedules enable row level security;
alter table quarry_jobs enable row level security;
alter table quarry_plans enable row level security;
alter table quarry_questions enable row level security;
alter table quarry_job_events enable row level security;
alter table quarry_leads enable row level security;
alter table quarry_lead_sources enable row level security;
alter table quarry_seen_leads enable row level security;
alter table quarry_cost_ledger enable row level security;
alter table quarry_settings enable row level security;
alter table quarry_exports enable row level security;

create policy quarry_briefs_read on quarry_briefs for select to authenticated using (can_read_project(project_id));
create policy quarry_briefs_insert on quarry_briefs for insert to authenticated with check (can_write_project(project_id) and created_by = auth.uid());

create policy quarry_schedules_read on quarry_schedules for select to authenticated using (can_read_project(project_id));
create policy quarry_schedules_write on quarry_schedules for all to authenticated
  using (can_write_project(project_id)) with check (can_write_project(project_id));

create policy quarry_jobs_read on quarry_jobs for select to authenticated using (can_read_project(project_id));
create policy quarry_plans_read on quarry_plans for select to authenticated using (can_read_project(project_id));
create policy quarry_questions_read on quarry_questions for select to authenticated using (can_read_project(project_id));
create policy quarry_events_read on quarry_job_events for select to authenticated using (can_read_project(project_id));
create policy quarry_leads_read on quarry_leads for select to authenticated using (can_read_project(project_id));
create policy quarry_sources_read on quarry_lead_sources for select to authenticated using (can_read_project(project_id));
create policy quarry_seen_read on quarry_seen_leads for select to authenticated using (can_read_project(project_id));
create policy quarry_exports_read on quarry_exports for select to authenticated using (can_read_project(project_id));

-- The cost ledger is the operator's: unit costs are not for customers.
create policy quarry_cost_read on quarry_cost_ledger for select to authenticated using (is_platform_admin());

-- Settings: platform and plan levels are platform-admin only; org levels are readable by members and written by owners/admins;
-- project levels follow the project rules.
create policy quarry_settings_platform on quarry_settings for all to authenticated
  using (scope in ('platform', 'plan') and is_platform_admin())
  with check (scope in ('platform', 'plan') and is_platform_admin());
create policy quarry_settings_org_read on quarry_settings for select to authenticated
  using (scope = 'org' and exists (select 1 from memberships m where m.org_id = quarry_settings.scope_id and m.user_id = auth.uid()));
create policy quarry_settings_org_write on quarry_settings for all to authenticated
  using (scope = 'org' and can_admin_org(scope_id)) with check (scope = 'org' and can_admin_org(scope_id));
create policy quarry_settings_project_read on quarry_settings for select to authenticated
  using (scope = 'project' and can_read_project(scope_id));
create policy quarry_settings_project_write on quarry_settings for all to authenticated
  using (scope = 'project' and can_write_project(scope_id)) with check (scope = 'project' and can_write_project(scope_id));

-- Platform admins can see every job (for the console).
create policy quarry_jobs_platform_read on quarry_jobs for select to authenticated using (is_platform_admin());

-- ---------- Realtime: progress feed and job status ----------
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table quarry_job_events;
    alter publication supabase_realtime add table quarry_jobs;
  end if;
end $$;
