-- The written answer of a research search (general_research): the text, the numbered sources it cites and any caveats.
-- Nullable: lead searches have no single answer. Readable wherever the job is (the job's own row-level security applies).
alter table quarry_jobs add column result jsonb;
