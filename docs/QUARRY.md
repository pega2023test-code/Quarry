# Quarry

Working design doc for Quarry, an AI lead-generation agent (later a general web research agent) built on this starter. The requirements live in [QUARRY_BRIEF.md](QUARRY_BRIEF.md); this file is the condensed architecture and the running status. **Resume a session with:** "Read docs/QUARRY_BRIEF.md and docs/QUARRY.md; we're starting M<n>".

## Status

| Milestone | State |
|---|---|
| M0 Orientation | done (this doc, rename, brief committed) |
| M1 Database | not started |
| M2 Engine skeleton | not started |
| M3 Understand → plan | not started |
| M4 Run pipeline (company_leads) | not started |
| M5 Settings and console | not started |
| M6 Phase 2 | not started |
| M7 Phase 3 | not started |
| M8 Evaluation and hardening | not started |

## What it does

A person writes a free-form paragraph. Quarry classifies the use case itself (`company_leads`, `decision_makers`, `buyer_requirements`, `general_research`), builds an ICP and target segments, asks at most 3 questions per round (2 rounds), then shows a plan (columns, sources, queries, page budget, estimated credits) for approval. Nothing is scraped before approval. On approval credits are reserved and the job runs discover → fetch → extract → enrich → verify → deliver, streaming progress. Results are a table where each field carries a source URL, evidence and confidence, and each lead a fit score. Unused credits are refunded at settlement.

## Architecture

```
Web (Next.js) ──► API (Fastify /v1) ──► Postgres (Supabase, RLS)
                       │  enqueue {job_id} only
                       ▼
                  Redis (BullMQ)  ◄── Node worker (schedules, alerts)
                       │
                       ▼
              apps/engine (Python 3.13)  ──► Postgres (service role, scoped by job)
                       │   POST /internal/v1/engine/credentials (ENGINE_INTERNAL_TOKEN)
                       └──────────────► API (decrypts vault keys; engine keeps them in memory only)
```

- Queues: `quarry-understand` (understand, profile, clarify, plan) and `quarry-run` (execution). Concurrency per queue and per org from plan limits.
- The queue payload is `{job_id}` only. The engine derives `org_id`/`project_id` from the job row and scopes every query by them.
- Credentials never go in Redis and are never decrypted in Python. The API route verifies the job is `running` or `planning`, then returns the org's own key, else the platform key within the monthly allowance. Kinds: `llm`, `search`, `apify`, `enrichment:<provider>`.
- Platform search/Apify keys are stored through the existing vault from the platform console, not env vars.

## Job states

`draft → understanding → awaiting_input ⇄ understanding → planning → awaiting_approval → queued → running → completed | partial | failed | cancelled`

Plan edits create a new `quarry_plans` version. Partial results are kept on failure or cancellation. A run stops at the first of: page budget, credit reservation, time limit, target lead count; the reason is stored in `stop_reason`.

## Engine stages (`apps/engine/quarry_engine/stages/`)

understand → profile → clarify → plan → discover → fetch ladder (http → browser → Apify) → extract → enrich (Phase 2) → verify → deliver; `research` for Phase 3. Every stage has pydantic input/output models (`BriefSpec`, `ICP`, `Segment`, `Question`, `Plan`, `Column`, `SourceStrategy`, `LeadRecord`, `FieldValue{value, source_url, evidence, confidence}`). Extraction never invents values: absent means null.

## Data model (migrations 0008+)

`quarry_briefs`, `quarry_jobs`, `quarry_questions`, `quarry_plans`, `quarry_job_events` (Realtime), `quarry_leads`, `quarry_lead_sources`, `quarry_seen_leads`, `quarry_schedules`, `quarry_cost_ledger`, `quarry_settings`, `quarry_exports`. RLS on every table in the same migration using `can_read_project` / `can_write_project` / `can_admin_org`; platform/plan settings are platform-admin only. Credit RPCs `reserve_quarry_credits` and `settle_quarry_credits` are atomic, security definer, service-role only, added beside the existing message-quota functions.

## Settings cascade

platform → plan → org → project → job; each level may only narrow the one above. One resolver in TypeScript (`packages/core`) and one in Python, both tested against shared JSON fixtures. Settings cover page/lead/concurrency caps, enabled use cases and fetch backends, search provider and models per role, credit pricing and ledger unit costs, qualified threshold, freshness, default geography (India), domain allow/deny, retention, scheduling and webhook permissions.

## Compliance defaults (enforced in code)

- Public pages only; no logins; no CAPTCHA solving; stop on bot walls and record why.
- Respect robots.txt and crawl-delay; user agent `QuarryBot/1.0 (+<WEB_PUBLIC_URL>/bot)`; per-domain and global rate limits.
- Personal contact details come only from enrichment providers, never scraped from pages.
- SSRF guard on every outbound request (httpx transport and Playwright route interception), mirroring `packages/providers/src/net/safeFetch.ts`. Deployment should also apply network-level egress rules.
- No secrets, decrypted credentials or full scraped personal data in logs.

## Starter facts that shape the plan (found in M0)

- Credits today are one-at-a-time: `reserve_message_quota(org, message_uuid)` takes 1 from `org_billing.balance` and records it in `message_quota_charges`. Quarry needs an **amount-based** reserve/settle keyed by job, so `reserve_quarry_credits` is a new table (`quarry_credit_charges`) plus functions, following the same `for update` lock, `held`/`expired`/`exhausted` returns and service-role-only grants.
- Plan limits live in `billing_plans` (`message_limit`, `duration_days`). Quarry-specific per-plan values (credits per qualified lead, job minimum) go in `quarry_settings` at plan scope.
- Model picking uses `selectProviderAndModel` with task profiles in `packages/providers/src/router/taskProfiles.ts`; Quarry task types (`quarry_understand`, `quarry_extract`, …) are added there.
- The worker is a single 5-minute tick plus a scheduler queue (`apps/worker/src/queues.ts`); schedules and job-finished alerts extend it (pattern: `pushBilling.ts`).
- The Ask AI example (`apps/api/src/routes/askAi.ts`, `apps/web/src/app/(dashboard)/ask-ai/`) is the worked pattern; remove it once Quarry's pages replace its role.

## Runbook (filled in as milestones land)

Local Python must be 3.13 (the machine has 3.14; use `uv` to provision 3.13). Engine env vars: `ENGINE_INTERNAL_TOKEN`, `API_INTERNAL_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `REDIS_URL`, `ENGINE_CONCURRENCY`, optional `SENTRY_DSN`. The engine and the Node worker both need paid Render plans (Chromium; schedules must not sleep).
