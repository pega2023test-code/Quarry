# Quarry

AI lead generation and web research, built on a multi-tenant SaaS starter. Start with [docs/QUARRY.md](docs/QUARRY.md); the sections below describe the starter it is built on.

## The starter

A starting point for a multi-tenant web product. The parts every one of them needs are already built and tested, so a new project only has to build **its own features for its customers**.

## What is already built

**For you, the operator (the platform console, `/platform`)**
- Online payment setup (Easebuzz merchant key and salt, test or live) and plans: trial, Basic, Pro, with price, credits and duration you can edit.
- Customers: every organization, its plan, credits left, usage; give a plan, add credits, extend, lift the limit, pause, and switch optional features on per customer.
- Platform emails: sender name and the wording of invites, welcome and alerts.
- AI for customers who have no key of their own: your key, and a monthly allowance per customer.

**For your customers (the client console)**
- Sign-up and sign-in: Google, email and password, magic link, forgot password, strong password rules, no reuse of the last five.
- A free **trial** on sign-up, then buying a plan with online payment. Credits are counted atomically; when they run out or the plan ends, usage is put on hold with a clear notice and an alert.
- Organization, projects (workspaces) and team: invite people as admin, viewer or project-only viewer.
- Integrations: connect their own LLM keys (Anthropic, OpenAI, Gemini, OpenRouter), tested, stored encrypted, health-checked every hour, with an email to the owners when one stops working.
- Installable on a phone (PWA) with **phone and browser alerts**, per-person alert choices, and an offline page.

**Under the hood**
- Next.js 14 (web), Fastify (API), a BullMQ worker, Supabase (Postgres, Auth, row-level security), Redis.
- One error format from the API, structured logs, error boundaries, request timeouts; compressed responses; rate limits; security headers.
- 350+ unit tests, strict TypeScript, unused-code checks.

## What is left for you

Everything specific to your product: your tables, your API routes, your pages. [docs/EXTENDING.md](docs/EXTENDING.md) shows how, step by step.

## Start here

**Working on a project built from this? Read [docs/NEXT_STEPS.md](docs/NEXT_STEPS.md) first**: a checklist from setup to launch. (Coding agents: see [CLAUDE.md](CLAUDE.md).)

1. [docs/SETUP.md](docs/SETUP.md): create the Supabase project, apply the schema, set the environment, make yourself a platform admin, deploy.
2. [docs/EXTENDING.md](docs/EXTENDING.md): add a feature (a table, an API route, a page, a background task, an alert, a per-customer switch).
3. [docs/ERROR_HANDLING.md](docs/ERROR_HANDLING.md) and [docs/PWA_AND_PUSH.md](docs/PWA_AND_PUSH.md): how errors and phone alerts work.

## Layout

| Path | What it is |
|---|---|
| `apps/web` | Next.js app: login, dashboard, organization, billing, project settings, the platform console. Deploy to Vercel. |
| `apps/api` | Fastify API under `/v1`. Deploy to Render (or any Node host). |
| `apps/engine` | Quarry's research engine (Python 3.13): understands a brief, plans, searches, reads pages, extracts and verifies leads. Deploy to Render (Docker). See [docs/QUARRY.md](docs/QUARRY.md). |
| `eval` | Evaluation kit: golden briefs, scoring, runner, load test. |
| `apps/worker` | Background tick: integration health, connection alerts, AI model catalog, usage-stopped alerts. Deploy to Render. |
| `packages/core` | Logic shared by the apps: password rules, feature flags, alert preferences. |
| `packages/db` | The schema (`supabase/migrations`), the database client, encryption of saved keys, billing helpers. |
| `packages/providers` | The LLM provider adapters, model picking, Web Push, platform email, safe outbound fetch. |

## Commands

```bash
pnpm install
pnpm -r build              # builds core, db and providers first (the apps import their built output)
pnpm -r test
pnpm --filter @app/web dev   # then @app/api and @app/worker in their own terminals
pnpm run ci                 # both stacks: build, test, then engine lint + tests (needs uv)
```

Every package fails the build on unused variables and parameters. `node scripts/find-dead-exports.mjs` lists exports nothing uses.

## Rename it

`@app/*` is the package scope and "Quarry" the display name. Set `APP_NAME` (API and worker) and `NEXT_PUBLIC_APP_NAME` (web), edit `packages/db/supabase/config.toml` email subjects, and search for `@app/` if you want another scope.
