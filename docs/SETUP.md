# Setup

From nothing to a running product with you as the platform operator. Allow about an hour. Nothing here needs code changes.

## 0. What you need

- Node 20 or newer and pnpm 9 (`corepack enable`).
- Accounts: Supabase (database and sign-in), Redis (Upstash's free tier works; use the TCP `redis://` or `rediss://` URL), Render (API and worker) and Vercel (web). Resend for the emails you send yourself (invites, welcome, alerts). Easebuzz if you take online payments (India).

## 1. Supabase

1. Create a project. Copy the project URL, the `anon` key and the `service_role` key (Project Settings, API).
2. Apply the schema: from `packages/db`, run `npx supabase login`, `npx supabase link --project-ref <ref>`, then `npx supabase db push --linked`. This applies everything in `packages/db/supabase/migrations`. The migrations were assembled from a working application but not run in the session that made this starter: if one fails, the error names the statement, and the fix is local to that file.
3. Authentication, URL Configuration: set the **Site URL** to your web address and add `https://<your-web-address>/**` (and `http://localhost:3000/**`) to the redirect URLs.
4. Authentication, Providers: turn on **Email** (magic link and password) and, if you want it, **Google** (a Google Cloud OAuth client whose redirect URI is the one Supabase shows).
5. Authentication, Emails: the subjects live in `packages/db/supabase/config.toml` and the HTML in `packages/db/supabase/templates`. Paste them into Supabase's email template screens, or push them with the CLI.

## 2. Secrets and settings

Copy `.env.example` and fill it in. Two values need generating:

```bash
openssl rand -base64 32      # CREDENTIAL_VAULT_MASTER_KEY
npx web-push generate-vapid-keys   # VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (phone alerts)
```

`CREDENTIAL_VAULT_MASTER_KEY` encrypts every integration key your customers save. It must be the same on the API and the worker, and changing it later makes saved keys unreadable. Keep it in a password manager.

## 3. Run it locally

```bash
pnpm install
pnpm -r build
pnpm --filter @app/api dev
pnpm --filter @app/worker dev
pnpm --filter @app/web dev
```

Open http://localhost:3000, sign in, and create your first organization and project.

## 4. Make yourself the platform operator

A platform operator is a row in `platform_admins` (not an organization role). In the Supabase SQL editor, after you have signed in once:

```sql
insert into platform_admins (user_id)
select id from auth.users where email = 'you@example.com';
```

Reload the app: **Platform console** appears in the menu (`/platform`). Anyone who signs up without being a platform admin only ever sees the client console.

## 5. Configure the platform (in the console, no code)

Open `/platform/configurations`:

1. **Online payment**: paste the Easebuzz merchant key and salt (stored encrypted, never shown again), choose Test or Live, switch payment on. The page shows the return and webhook addresses to enter in Easebuzz.
2. **Plans and pricing**: edit Trial, Basic and Pro (price, credits, days). A new organization starts on the Trial automatically.
3. **Platform emails**: the sender name and the wording of the invite, welcome and "connection stopped" emails.
4. **AI for customers without their own**: your key and a monthly allowance per customer, if you want to offer it.

Then `/platform/customers` lists every organization, its plan and what it has used, and lets you give a plan, add credits, extend, pause, or switch optional features on per customer.

## 6. Deploy

- **Web (Vercel):** import the repo, set the root directory to `apps/web`, and set `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_TAGLINE`, `NEXT_PUBLIC_CONTACT_EMAIL`.
- **API and worker (Render):** `render.yaml` describes both. Create them from the Blueprint or by hand with the same build and start commands, and set the variables listed there. `CORS_ORIGINS` must include your web address; `API_PUBLIC_URL` is the API's own address.
- Redeploy after changing any variable.

Free-tier hosting sleeps when idle. Point an uptime monitor (cron-job.org, UptimeRobot) at the API's `/health` and the worker's `/`, and a second one at the worker's `/tick`, which returns 503 when the background work has stopped.

## 7. Check it works

- Sign up with a second account: it gets a trial, a welcome email, and no platform console.
- Connect an AI key under Organization: it is tested and shows as Connected.
- Open **Quarry**, write a short brief: it plans within a minute; approve a small plan and the credit count on the dashboard drops by the leads that fit (see [QUARRY.md](QUARRY.md) for the engine, its variables and the first-deploy checks).
- Buy a plan with Easebuzz in Test mode: credits are added when the payment returns.
- Alerts: open the bell menu on your phone, turn alerts on, and send a test.

## Moving to a new domain

Installs and alerts belong to one web address, so choose the domain before many people install the app. When it changes: add it in Vercel; update `WEB_PUBLIC_URL` and `CORS_ORIGINS`; update the Supabase Site URL and redirect URLs (and the Google OAuth client's authorized origins); people re-install and turn alerts on again.
