# Quarry build brief

This is the source-of-truth brief for building Quarry on top of this repository (cloned from the saas-starter template). To resume in a fresh session: "Read docs/QUARRY_BRIEF.md and docs/QUARRY.md; we're starting M<n>".

You are implementing Quarry, an AI lead-generation agent (later a general-purpose web research agent), on top of this repository, which was cloned from the saas-starter template. Read this whole brief before doing anything.

==================================================
0. HOW TO WORK
==================================================
- First read README.md, CLAUDE.md, docs/NEXT_STEPS.md, docs/EXTENDING.md, docs/ERROR_HANDLING.md and docs/PWA_AND_PUSH.md. Follow every rule in CLAUDE.md: RLS on every table, permission checks, masked secrets, plain-words errors, new numbered migrations only (never edit 0001–0007), rebuild packages after changes, and tests for every route.
- Work out where setup stands (.env present? migrations applied? Ask AI example still there?) and tell me before writing features.
- Build in the milestones in section 9, in order. At the end of each milestone: run pnpm -r build, pnpm -r test, the web lint, and pytest for the engine. Then summarize what changed, list the migrations/env vars/deploy steps I must do, and STOP for my review. Do not start the next milestone until I say so.
- Before each milestone, show a short plan of the files you will create or change.
- Ask me when something is genuinely ambiguous. Never invent API details for third-party services: check their current docs or ask.
- Do not claim migrations work until they have been run against a real database.
- Never commit secrets. Never log API keys, decrypted credentials, or full scraped personal data.

==================================================
1. PRODUCT
==================================================
Name: Quarry. Set APP_NAME / NEXT_PUBLIC_APP_NAME to "Quarry". Keep the @app/* package scope.

A user writes a free-form paragraph: who they are, what they sell or need, what they want, and why. Quarry:
1. Understands the intent and classifies the use case itself (the user does not pick it). Use cases:
   - company_leads: target companies
   - decision_makers: people at target companies (Phase 2)
   - buyer_requirements: RFQs, tenders, buy requests, project postings (Phase 2)
   - general_research: open questions, synthesized answers (Phase 3)
2. Builds an ideal customer profile (ICP) and suggests target segments, each with a one-line reason. The user can accept, edit, or remove segments.
3. Asks clarifying questions, but only when an answer would change the plan. At most 3 per round, at most 2 rounds.
4. Produces a plan for approval: output columns (agent-chosen, user-editable), source strategy, search queries, page budget, and an estimated credit cost. Nothing is scraped before approval.
5. On approval, reserves credits and runs: discover → fetch → extract → enrich → verify → deliver, streaming progress to the UI.
6. Delivers a table where every field has its source URL and a confidence score, and every lead has a fit score against the ICP. The user can filter, refine, export (CSV, XLSX, webhook), and schedule recurring runs.
7. Settles credits at the end, refunding anything unused.

Output is table-first but flexible. Columns are dynamic per job: store fields as JSON, with the column definitions in the plan.

==================================================
2. ARCHITECTURE
==================================================
Keep everything from the starter (web, API, worker, Supabase, Redis, billing, keys, push). Add one new service:

apps/engine: a Python 3.13 service (web-scout-ai requires >=3.13,<3.14; pin 3.13).
- Consumes jobs from Redis using the Python "bullmq" package (same protocol as the Node BullMQ side).
- Writes progress events and results directly to Supabase with the service role key.
- Uses web-scout-ai (MIT), crawl4ai, Playwright, httpx and LiteLLM.
- Exposes a small health server (/ and /health) like the Node worker does.

Flow:
1. Web → API: create a brief, answer questions, approve a plan.
2. API writes rows and enqueues {job_id} only. Never put user data or keys in the queue payload.
3. Engine loads the job row, derives org_id/project_id from the DB (never trusts the payload), runs the stage, and writes events and results.
4. The Node worker starts scheduled runs and sends push/email alerts on job completion or failure, using the existing alert system.

Queues: "quarry-understand" (understand + profile + clarify + plan) and "quarry-run" (execution). Set concurrency limits per queue, and per org from the plan limits.

Engine security rules (the engine uses the service role, so it bypasses RLS):
- Every query is scoped by the org_id/project_id read from the job row.
- The engine never reads another org's data, and has tests proving this.

LLM credentials:
- Org LLM keys are encrypted by the Node vault (CREDENTIAL_VAULT_MASTER_KEY). Do NOT reimplement decryption in Python, and do NOT put keys in Redis.
- Add an internal API route: POST /internal/v1/engine/credentials.
  - Authenticated with ENGINE_INTERNAL_TOKEN (constant-time compare). Not exposed to browsers, not covered by CORS, rate-limited.
  - Takes {job_id, kind}, verifies the job is running or planning, and returns the decrypted credential the job is allowed to use. Order: the org's own key first, otherwise the platform key within the org's monthly allowance (use the existing allowance logic).
  - Kinds: llm, search, apify, enrichment:<provider>.
- The engine keeps credentials in memory only, for the life of the job.

Model routing: use the existing model catalog and picking logic where possible. Use a cheap fast model for classification and extraction and a stronger model for understanding and planning. Both are configurable in the settings cascade. Map to LiteLLM model ids in the engine.

==================================================
3. ENGINE PIPELINE (apps/engine/quarry_engine/)
==================================================
Use pydantic models for every stage's input and output: BriefSpec, ICP, Segment, Question, Plan, Column, SourceStrategy, LeadRecord, FieldValue{value, source_url, evidence, confidence}.

Stages (one module each under stages/):
- understand.py: brief → BriefSpec {use_case, user_profile, offer, goal, geography, filters, exclusions, unknowns}. Use JSON-schema-constrained output with retry on validation failure.
- profile.py: BriefSpec → ICP + ranked target segments with reasons. Optionally runs web-scout-ai run_web_research for market context when the feature flag allows. Cap its cost.
- clarify.py: produces questions only for unknowns that change the plan. Job state becomes awaiting_input. Answers resume the flow.
- plan.py: builds the Plan (columns with types and descriptions, sources, queries, page budget, estimated leads, estimated credits) using the cost formula from settings. Job state becomes awaiting_approval. The user's plan edits create a new plan version.
- discover.py: runs search queries through a SearchProvider interface. Default implementation: Serper. Also add a Brave implementation. Include use-case-specific source lists (directories, tender portals), configurable in settings. Dedupes URLs.
- fetch/ladder.py: per URL, escalates HttpFetcher (httpx) → BrowserFetcher (crawl4ai / Playwright, for JS-rendered pages) → ApifyFetcher (Apify AI Web Scraper / actors, only if enabled for the plan and org). Each failure is recorded with a reason (blocked, timeout, robots, irrelevant, error) in job_events.
- extract.py: page content → LeadRecord(s) matching the plan's columns. Every field gets source_url, a short evidence snippet, and confidence. Never invent values: return null when a value is absent.
- enrich/: EnrichmentProvider interface (Phase 2). Implementations are added behind it. Uses org BYO keys via the credentials endpoint.
- verify.py:
  - entity resolution and dedupe (normalized domain + normalized name),
  - skip fingerprints in seen_leads for the project,
  - freshness cutoff for dated items (configurable),
  - email syntax/MX check,
  - an ICP fit score (0–100) with a one-line reason,
  - a "qualified" flag based on a configurable threshold.
- deliver.py: writes leads and lead_sources, updates job totals, emits completed. Partial results are kept on failure or cancellation.
- research.py (Phase 3): general_research use case using web-scout-ai synthesis; stores the answer + scraped evidence.

Cross-cutting modules:
- guard/ssrf.py: block private, loopback, link-local (incl. 169.254.169.254), CGNAT, multicast, reserved and unique-local addresses, after DNS resolution. Re-check on every redirect hop. Apply it to:
  - httpx, via a custom transport that validates the connected address,
  - Playwright/crawl4ai, via request interception (page.route) on EVERY request including subresources; block anything that fails,
  - only http/https schemes, with response size and time caps.
  Mirror the rules in packages/providers/src/net/safeFetch.ts, with tests covering the same cases as safeFetch.test.ts. Also document that deployment should add network-level egress rules as defense in depth.
- guard/robots.py: fetch and cache robots.txt per host. Respect disallow and crawl-delay. Use the user agent "QuarryBot/1.0 (+<WEB_PUBLIC_URL>/bot)".
- guard/ratelimit.py: per-domain politeness limits (Redis-backed) plus a global concurrency cap.
- Compliance (enforced in code, not just docs):
  - public pages only, no logins, no CAPTCHA solving,
  - stop on bot walls and record a reason,
  - contact details for individuals come only from enrichment providers, not scraped from pages.
- costs.py: record every page fetch, search call, Apify call and LLM token usage to cost_ledger with unit costs from settings.
- events.py: append job_events (stage, message, counts, level). Throttle to avoid flooding.
- Cancellation: check the job's cancel flag between steps and inside the fetch loop.
- Budgets: stop at the page budget, credit reservation, time limit, or target lead count, whichever comes first. Report why it stopped.

==================================================
4. DATABASE (new migrations from 0008 onwards)
==================================================
First read 0001–0007 to learn the existing tables, helper functions (can_read_project, can_write_project, can_admin_org), and how credits are stored in 0004. Then add:
- quarry_briefs: project_id, org_id, created_by, text, parsed spec jsonb, use_case.
- quarry_jobs: brief_id, project_id, org_id, status, use_case, current_plan_id, budgets, credits_reserved, credits_used, stop_reason, cancel_requested, schedule_id, timestamps.
  Status enum: draft, understanding, awaiting_input, planning, awaiting_approval, queued, running, completed, partial, failed, cancelled.
- quarry_questions: job_id, round, question, options jsonb, answer, answered_by.
- quarry_plans: job_id, version, plan jsonb, estimated_credits, approved_by, approved_at.
- quarry_job_events: job_id, stage, level, message, data jsonb, created_at. Enable Supabase Realtime on this table and on quarry_jobs.
- quarry_leads: job_id, project_id, org_id, fields jsonb, fit_score, fit_reason, qualified, fingerprint, created_at.
- quarry_lead_sources: lead_id, field, url, evidence, confidence.
- quarry_seen_leads: project_id, fingerprint, first_seen_job_id (unique project_id + fingerprint).
- quarry_schedules: project_id, brief_id, plan snapshot, cron or interval, timezone, active, next_run_at.
- quarry_cost_ledger: job_id, org_id, kind, units, unit_cost, total, provider.
- quarry_settings: scope (platform | plan | org | project), scope_id, settings jsonb. Platform and plan scopes are readable and writable by platform admins only.
- quarry_exports: job_id, kind (csv | xlsx | webhook), status, url, created_by.

RLS on every table, in the same migration, with policies using the existing helpers. Engine writes go through the service role.

Credit RPCs (atomic, security definer, with tests via the mock), added alongside the existing message quota functions rather than replacing them:
- reserve_quarry_credits(org_id, job_id, amount) → ok | exhausted | expired | held
- settle_quarry_credits(job_id, used) → refunds reserved minus used

Billing unit: credits per qualified lead, plus an optional per-job minimum. Configurable per plan.

Generate or extend the TypeScript row types the starter uses.

==================================================
5. SETTINGS CASCADE
==================================================
Resolution order: platform → plan → org → project → job. Each level can only narrow the limits from the level above (e.g. a project cannot exceed the plan's page cap).

Implement the resolver once in TypeScript (packages/core) and once in Python, with shared fixture tests (JSON fixtures both test suites read) so they cannot drift.

Settings include:
- max pages per job, max concurrent jobs, max leads per job
- enabled use cases and fetch backends (http, browser, apify)
- search provider and default model per role
- credits per qualified lead, minimum per job, unit costs for the ledger
- qualified score threshold, freshness cutoff days
- default geography (India by default, configurable), domain allow and deny lists
- data retention days, scheduling allowed, webhook export allowed

==================================================
6. API (Fastify, under /v1, with tests using apps/api/src/test/supabaseMock.ts)
==================================================
- POST /v1/projects/:projectId/quarry/briefs: create brief + job, enqueue understand.
- GET /v1/quarry/jobs/:id (job + latest plan + open questions + totals), and GET /v1/projects/:projectId/quarry/jobs (paged).
- POST /v1/quarry/jobs/:id/answers: answer questions, re-enqueue understand.
- PUT /v1/quarry/jobs/:id/plan: user edits to segments, columns, budget; creates a new plan version and re-estimates.
- POST /v1/quarry/jobs/:id/approve: reserve credits (refuse with a clear message if insufficient), set queued, enqueue run.
- POST /v1/quarry/jobs/:id/cancel and POST /v1/quarry/jobs/:id/refine (creates a follow-up job from the same brief with a changed instruction).
- GET /v1/quarry/jobs/:id/leads (paged, filter, sort) and GET /v1/quarry/jobs/:id/events.
- POST /v1/quarry/jobs/:id/exports (csv | xlsx | webhook).
- CRUD for /v1/projects/:projectId/quarry/schedules.
- Settings endpoints for org and project levels; platform and plan levels inside the existing platform console routes.
- The internal credentials route from section 2.

Use requireProjectWrite and the related checks before any admin-client work. Viewers can read but not run jobs.

==================================================
7. WEB (Next.js)
==================================================
Add a "Quarry" nav entry and these pages, following the existing Ask AI example's patterns:
- New search: one large text box for the brief, with example briefs as hints.
- Job page: a single page that changes with status.
  - understanding: progress
  - awaiting_input: question cards
  - awaiting_approval: plan review with
    - ICP summary, and segment chips the user can accept, edit, or remove,
    - an editable column list,
    - the source strategy, budget slider, and estimated credits,
    - an Approve button
  - running: a live progress feed via Supabase Realtime (polling fallback), counters (pages, leads found, qualified), and a Cancel button
  - completed: results table with
    - dynamic columns, sorting, filtering, and a qualified-only toggle,
    - per-cell source popover (URL, evidence, confidence),
    - fit score with reason,
    - export, refine, and schedule actions
- Jobs list per project, and a schedules page.
- Org/project settings sections for Quarry. A platform console section for platform and plan settings, platform search/Apify keys, and a cost-vs-revenue view from the cost ledger.
- Mobile-friendly. Push alert on job finished or failed, using the existing push system and per-person alert preferences.

==================================================
8. DEPLOYMENT & CONFIG
==================================================
- apps/engine/Dockerfile: python:3.13-slim, install deps, playwright install --with-deps chromium, and crawl4ai setup. Run as a non-root user.
- Add the engine to render.yaml as a Docker service on a paid plan (headless Chromium does not fit the free plan). Note that the Node worker also needs a paid plan so schedules don't sleep.
- New env vars, documented in .env.example:
  - ENGINE_INTERNAL_TOKEN (API + engine)
  - API_INTERNAL_URL (engine)
  - SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, REDIS_URL (engine)
  - ENGINE_CONCURRENCY
  - SENTRY_DSN (optional)
- Platform keys for search and Apify are stored encrypted through the existing vault via the platform console, not as env vars.
- Python tooling: uv or pip-tools with a lockfile, ruff, mypy (strict on quarry_engine), and pytest with pytest-asyncio. Add a root script so CI runs both stacks.
- Update docs: a new docs/QUARRY.md (architecture, states, stages, settings, compliance defaults, runbook) and the NEXT_STEPS checklist.

==================================================
9. MILESTONES (stop after each)
==================================================
M0: Orientation. Report setup state; rename to Quarry; write docs/QUARRY.md from this brief; propose any changes to this plan.
M1: Database. Migrations for all tables, RLS, credit RPCs, settings, and row types. Tests for the RPC wrappers.
M2: Engine skeleton. Python project, Dockerfile, config, bullmq consumer, Supabase client scoped by job, events, cost ledger, health server, SSRF guard + robots + rate limiter with full tests, the internal credentials route on the API, and the settings resolver in both languages with shared fixtures.
M3: Understand → profile → clarify → plan. API routes for briefs, answers, plan edits, approve. Web pages for new search, questions, plan review. Tests with mocked LLM outputs.
M4: Run pipeline for company_leads. Discover (Serper + Brave), fetch ladder (http + browser), extract, verify, deliver; cancellation, budgets, credit settlement, live progress, results table, CSV/XLSX export. End-to-end test with recorded fixtures (no live network in CI).
M5: Settings and console. Org/project settings UI, platform console section, plan limits enforcement, cost ledger view.
M6 (Phase 2): decision_makers with the EnrichmentProvider interface (ask me which providers first); buyer_requirements with configurable sources; seen-lead memory; schedules run by the Node worker; Apify fallback; webhook export; job-finished alerts.
M7 (Phase 3): general_research via web-scout-ai synthesis, with an answer view showing cited evidence.
M8: Evaluation and hardening.
  - eval/ folder with a golden set format (brief + expected lead characteristics) and a runner that reports precision@20, qualified rate, cost per qualified lead, and time per job. Seed it with 10 example briefs and ask me for real ones.
  - Load test of concurrent jobs, security review of the engine's service-role usage and the internal endpoint, retention/deletion job.

==================================================
10. QUALITY BAR
==================================================
- Strict TypeScript; no unused exports. Python passes ruff + mypy strict.
- No live network calls in tests: mock LLM, search, and fetch with recorded fixtures.
- Every user-facing error is plain words; never leak provider or database errors.
- Every scraped value is traceable to a source URL. If the engine can't source a value, it leaves it empty.

==================================================
11. WORKFLOW NOTES (owner's checklist per milestone)
==================================================
A build this long outgrows a single session's context. Start a fresh session per milestone with: "Read docs/QUARRY_BRIEF.md and docs/QUARRY.md; we're starting M<n>".

At each milestone stop, the owner will:
- Read its summary and do the manual steps it lists: apply migrations (npx supabase db push --linked from packages/db), set env vars, redeploy.
- Check it by running the app and trying the feature (tests use mocks, so passing tests alone are not enough).
- Commit with the milestone name, so it can be rolled back cleanly.
- Start a fresh session for the next milestone, pointing it at the two docs.

What to scrutinize most:
- M1: every new table has row-level security and the credit functions are atomic. Mistakes here are expensive to fix later.
- M2: the SSRF guard and the internal credentials endpoint. These are the two biggest security risks in the design.
- M4: run 3–5 real briefs from target customers and judge the leads by hand. This is the first point where we learn whether Quarry is actually good. Save those briefs; they become the M8 evaluation set.
