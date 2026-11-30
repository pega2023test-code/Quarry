# Quarry

Architecture, states, settings, compliance defaults and the runbook for Quarry, an AI lead-generation and web-research agent built on this starter. The requirements are in [QUARRY_BRIEF.md](QUARRY_BRIEF.md). **To continue work in a new session:** "Read docs/QUARRY_BRIEF.md and docs/QUARRY.md; we're working on <topic>".

## Status

| Milestone | State |
|---|---|
| M0 Orientation | done |
| M1 Database (0008-0013, RLS, credit RPCs, row types) | done; **run on a real Postgres only in tests (PGlite), not yet on your Supabase project** |
| M2 Engine skeleton, guards, internal credentials route, settings cascade | done |
| M3 Understand, profile, clarify, plan; API routes; web pages | done |
| M4 Run pipeline (company_leads), exports | done; **never run against the live web yet** (tests use recorded pages) |
| M5 Settings and platform console | done |
| M6 Schedules, webhook export, alerts, enrichment interface, decision_makers, buyer_requirements | done; **no enrichment provider is built** (see below) |
| M7 General research | done (own guarded pipeline, not the `web-scout-ai` runtime: see below) |
| M8 Evaluation, load test, retention, security review ([SECURITY_REVIEW.md](SECURITY_REVIEW.md)) | done; the evaluation set is a seed, replace it with real briefs |

## What it does

A person writes a free-form paragraph. Quarry classifies the use case itself (`company_leads`, `decision_makers`, `buyer_requirements`, `general_research`), builds an ICP and target segments, asks at most 3 questions per round (2 rounds), then shows a plan (columns, sources, queries, page budget, estimated credits) to approve. Nothing is searched before approval. On approval credits are reserved and the job runs discover, fetch, extract, enrich, verify, deliver, with live progress. Results are a table where each value has its source address, a short quote and a confidence, and each lead a fit score. Unused credits are refunded when the job ends.

## Architecture

```
Web (Next.js) ──► API (Fastify /v1) ──► Postgres (Supabase, RLS)
                       │ enqueue {job_id} only
                       ▼
                  Redis (BullMQ) ◄──── Node worker: scheduled runs, job-finished alerts, retention
                       │
                       ▼
              apps/engine (Python 3.13) ──► Postgres (service role, every query scoped by the job)
                       │  POST /internal/v1/engine/credentials  (ENGINE_INTERNAL_TOKEN)
                       └──────────────────► API (decrypts vault keys; the engine keeps them in memory for the job only)
```

- Queues: `quarry-understand` (understand, profile, clarify, plan; job status `understanding`/`planning`) and `quarry-run` (status `queued`). A delivery whose job is in another state is ignored. Each organization runs at most `maxConcurrentJobs` at once (Redis slots); extra jobs are re-queued with a delay.
- The queue payload is `{job_id}`. The engine reads org and project from the job row, never from the payload.
- Keys never go in Redis and are never decrypted in Python. The credentials route checks the job is understanding, planning or running, then returns the organization's own key, else the platform's (for AI, within the monthly allowance, counted once per job). Kinds: `llm` (role `strong`/`fast`), `search`, `apify` (refused unless the plan enables it), `enrichment:<provider>`. Platform keys live in `platform_credentials` as `quarry_search_serper`, `quarry_search_brave`, `quarry_apify`, set in the platform console.
- Models: the starter's catalog and picker choose per role (`quarry_strong`: understanding, planning, answers; `quarry_fast`: extraction, fit scoring). `modelStrong`/`modelFast` settings can pin one. The engine maps provider and model to a LiteLLM id.

## Job states

`draft, understanding, awaiting_input, planning, awaiting_approval, queued, running, completed | partial | failed | cancelled`

Moves between states are conditional updates ("only if still in state X"), so two clicks cannot both win. `partial` means it stopped on the time limit or a search failure with results kept. A run stops at the first of: page budget, credits reserved (billable leads), time limit, lead target, cancel; the reason is in `stop_reason`. Leads are delivered after every batch of pages, so a failure or cancel keeps what was found.

## Credits

Billing unit: credits per qualified lead (`creditsPerQualifiedLead`), with a per-job minimum (`minCreditsPerJob`) charged once real work was done. Approve reserves the plan's estimate (the most the job can cost: target leads times the rate, never below the minimum); `reserve_quarry_credits` and `settle_quarry_credits` are atomic (one row lock on `org_billing`), idempotent per job, and service-role only. Settlement bills qualified leads and refunds the rest. A run never delivers more qualified leads than its reservation can pay for.

## Settings cascade

platform, then plan, then organization, then project, then the job's own budget. The platform sets values freely; each level below can only narrow limits, switch permissions off, or choose among what is allowed. Pricing and directory lists belong to the platform and plan only. One resolver in TypeScript (`packages/core/src/quarrySettings.ts`) and one in Python (`apps/engine/quarry_engine/settings.py`), tested against `shared/quarry-settings-fixtures.json`; the plan estimate has `shared/quarry-estimate-fixtures.json`. Change a rule in one language and the other's tests fail until both agree. The settings are frozen into the job at approval (`settings_snapshot`).

Settings: pages, leads, minutes and concurrent jobs; enabled use cases and fetch backends; search provider and models; credits per qualified lead, minimum, unit costs for the ledger; qualified threshold; freshness days; default geography (India); allow and deny domains; retention days; scheduling, webhook export and market research permissions; directory/portal lists per use case.

## Compliance defaults (enforced in code, with tests)

- Public pages only. No logins, no CAPTCHA solving. A bot wall (HTTP 401/403/429 or a "prove you are human" page) stops that page with reason `blocked`; the ladder never escalates past a block.
- robots.txt is fetched per host, cached and obeyed (including crawl-delay); an unreadable robots.txt means do not crawl. User agent `QuarryBot/1.0 (+<WEB_PUBLIC_URL>/bot)`: **publish a page at `/bot`** saying who runs it and how to ask to be excluded.
- Per-domain politeness (Redis) and a per-organization job cap.
- An individual's contact details never come from web pages. Columns marked `from_enrichment` are dropped from extraction; an email read from a page is kept only if it is a role mailbox (info@, sales@...). Individual contact fields are filled only by an enrichment provider.
- Every value has its source address and an evidence quote that must appear in the page text, or the value is left empty.
- SSRF guard on every outbound fetch from the engine: private, loopback, link-local (incl. 169.254.169.254), CGNAT, multicast, reserved and unique-local addresses, after DNS resolution, on every redirect hop; the connection is pinned to the validated address. The browser route guard checks every request including subresources. **Network-level egress rules on the engine host are required** (block private ranges and the metadata address): the browser guard cannot pin DNS, so this closes the rebinding window. WebSockets are refused outright.
- No secret, decrypted credential or full scraped record is written to logs or events.

## Where things are

| Area | Files |
|---|---|
| Tables, RLS, credit functions | `packages/db/supabase/migrations/0008` to `0013`; row types `packages/db/src/quarry.ts`; migration tests `packages/db/src/quarryMigrations.test.ts` (PGlite, real Postgres) |
| API | `apps/api/src/routes/quarry.ts` (jobs), `quarrySettings.ts` (settings, platform keys, costs), `quarrySchedules.ts`, `engineInternal.ts`; `apps/api/src/quarry/exportFile.ts` |
| Engine | `apps/engine/quarry_engine/`: `worker.py`, `db.py` (scoped access), `guard/` (ssrf, browser, robots, ratelimit), `search/`, `fetch/`, `stages/` (understand, profile, clarify, plan, run, extract, verify, deliver, research), `enrich/` |
| Worker | `apps/worker/src/quarrySchedules.ts`, `quarryAlerts.ts`, `quarryRetention.ts` |
| Web | `apps/web/src/app/(dashboard)/quarry/`, `components/quarry/`, `lib/quarry.ts`; platform page `platform/quarry/` |
| Evaluation | `eval/` (see its README); in-process concurrency tests `apps/engine/tests/test_load.py` |

## Decisions worth knowing

- **Research does not run `web-scout-ai`.** It fetches with its own stack (so our address checks and robots rules would not apply) and reads model keys from process environment variables (unsafe when one engine serves many organizations). Research uses the same guarded search, fetch and extraction as everything else and then writes a cited answer (`stages/research.py`). The profile stage can read a little market background first (`researchContextEnabled`, capped at 5 pages and 3 searches).
- **No enrichment provider is built yet.** The interface and the step exist (`enrich/base.py`: `register_provider(name, factory)`); until one is registered, decision_makers finds names and titles from pages and leaves contact fields empty. Choose providers first, then add one behind the interface.
- **Serper's request format is the widely used one but was not verifiable from its own docs.** Confirm on first live use (`search/providers.py`, base URL overridable). Brave's and Apify's were checked against their documentation.
- BullMQ: Node `bullmq` 5.81.6 produces, Python `bullmq` 2.25.3 consumes. They share the Redis protocol but were not tested against each other here (no Redis locally): see the first-deploy checks below.

## Runbook

**Environment.** API and engine: `ENGINE_INTERNAL_TOKEN` (same value). Engine: `API_INTERNAL_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `REDIS_URL`, `WEB_PUBLIC_URL`, `ENGINE_CONCURRENCY` (default 2), optional `SENTRY_DSN`. The engine and the Node worker both need paid Render plans (Chromium; schedules must not sleep).

**First deploy, in order.**
1. Apply migrations (`npx supabase db push --linked` from `packages/db`). Check `quarry_job_events` and `quarry_jobs` are in the `supabase_realtime` publication.
2. Set the variables; deploy API, worker, engine, web.
3. Platform console, Quarry: save the Serper key (and Brave/Apify if used); set pricing on each plan.
4. Smoke test the queue: create a brief in the web app. The job should move `understanding` to `awaiting_approval` within a minute. If it stays in `understanding`, the Node and Python BullMQ sides are not talking: check the engine log and that both use the same Redis and queue names (`quarry-understand`, `quarry-run`).
5. Approve a small plan (10 pages, 3 leads) and watch the progress feed.
6. Publish the `/bot` page.

**Health.** Engine: `GET /` and `GET /health` (503 until the queue workers are up). Worker: `/` and `/tick`.

**When a job is stuck.** `quarry_job_events` is the log of what it did. A job in `running` whose engine died is retried once by BullMQ stall recovery and then fails; credits are settled by the engine on any failure it can catch, and reserved credits of a job that never settles show in `quarry_credit_charges` with `settled_at is null`.

**Retention.** The worker deletes leads, sources, progress log and research answers once a search is older than the retention period frozen in its settings (default 90 days), and stamps `purged_at`. Job rows, counters, the cost ledger, export records and the project's seen-lead memory are kept.

**Evaluation.** `eval/README.md`. Run it after any change to prompts, plan generation, extraction or verification; compare precision@20, qualified rate, cost per qualified lead and time per job.
