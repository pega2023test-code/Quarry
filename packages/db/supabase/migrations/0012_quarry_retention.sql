-- Retention: when a finished search's results are older than the retention period that applied to it (frozen in its settings snapshot
-- at approval), the worker deletes the leads, their sources and the progress log, and stamps the job here so it is not visited again.
-- The job row itself, its counters, the cost ledger and the audit trail of exports stay: they hold no scraped content.
alter table quarry_jobs add column purged_at timestamptz;
create index quarry_jobs_retention_idx on quarry_jobs (finished_at) where purged_at is null and finished_at is not null;
