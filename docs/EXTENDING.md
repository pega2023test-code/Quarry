# Building your product on the starter

Your features live next to what is already here and reuse its rules: who can see what, credits, errors, alerts. The product's own feature, **Quarry** (`apps/api/src/routes/quarry.ts` and `apps/web/src/app/(dashboard)/quarry/`), touches almost every piece: copy it as a pattern. (The starter's original Ask AI example has been removed.)

## The model in one minute

- **Organization**: the customer. It has a plan and credits, members, and integrations (LLM keys).
- **Project**: a workspace inside an organization (a brand, a team). Your own data hangs off a project.
- **Roles**: `owner` and `admin` can change things; `viewer` can read everything; `project_viewer` can read only the projects they were given.
- **Platform admin**: you. Not an organization role; managed in `platform_admins`.
- **Credits**: a plan sells units. `reserveMessageQuota` takes one atomically and exactly once (keyed by a uuid), `refundMessageQuota` gives it back. When the plan is used up or ended, usage is put on hold: the dashboard shows it, owners and admins get an alert, and the Billing page resumes it. Rename "credits" to what you sell (search the web app for "credits").

## Add a table (with the same access rules)

Add a migration `packages/db/supabase/migrations/0008_your_table.sql`:

```sql
create table tasks (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  title text not null,
  created_at timestamptz not null default now()
);
alter table tasks enable row level security;
create policy tasks_read  on tasks for select using (can_read_project(project_id));
create policy tasks_write on tasks for all
  using (can_write_project(project_id)) with check (can_write_project(project_id));
```

`can_read_project` and `can_write_project` already encode the roles above, so a viewer can read and only an owner or admin can write, with no API code involved. Apply it with `npx supabase db push --linked`. Add a row type to `packages/db/src/database.types.ts` and `apps/web/src/lib/types.ts`.

## Add an API route

Create `apps/api/src/routes/tasks.ts` as a Fastify plugin and register it in `apps/api/src/app.ts` (inside the `/v1` group, which already requires sign-in and applies a per-person rate limit). Inside a route:

- `req.supabase` queries **as the signed-in person**: row-level security does the access check. Use it for reads and for writes the person is allowed to make.
- `createAdminClient()` bypasses it. Use it only for work no person could do themselves, and check permission first with `requireProjectWrite(req, reply, projectId)` (`authz.ts`).
- Validate input with zod. Send errors with `reply.code(n).send({ error: "word", message: "Plain words" })`: the error envelope adds `status`, `errorCode`, `timestamp` and `requestId` to every failure.
- Rate-limit costly actions with `enforceActorLimits`.

## Add a page

Create `apps/web/src/app/(dashboard)/tasks/page.tsx` and add it to `NAV_GROUPS` in `apps/web/src/lib/nav.ts`. Use:

- `useWorkspace()` for the selected project (`pid`, `project`).
- `apiFetch("/v1/...")` for calls: it adds the token, a 60-second timeout, logs failures with their request id, and toasts failed changes in plain words. Pass `notify: "Saved"` (or `false`) to control the success message.
- The components in `components/ui` (see `/design` for all of them), `TablePagination` for long lists, `ErrorBoundary` around anything that might crash on bad data, and `UnsavedBar` for forms.

To keep per-project data in the shared state, load it in `refreshProjectData` in `components/WorkspaceProvider.tsx` (it also moves `dataVersion`, which pages can watch). To refresh on changes made elsewhere, subscribe to your table with Supabase realtime there (`supabase.channel(...).on("postgres_changes", ...)`); the starter ships no subscription.

## Call an LLM

```ts
const connections = await getAiConnections(admin, orgId);          // the organization's own keys, else the platform's
const picked = await selectProviderAndModel(admin, connections, "copilot_chat", estimateTokens(prompt, 800));
const text = await getAiCompleter(picked.provider)!(picked.credentials, { system, user: prompt, maxTokens: 800 });
await recordAiUsage(orgId, projectId, req.log);                    // counts against the platform's per-customer allowance
```

`selectProviderAndModel` picks the best connected provider and model for a task type (`packages/providers/src/router/taskProfiles.ts`): add your own task types there. Keys are decrypted only inside the API and worker.

## Add another kind of integration

Today integrations are LLM keys. To add one (email, storage, a CRM): add its provider ids and a tester in `packages/providers/src` (see `registry.ts`), add the kind to `connection_kind` in a migration (`alter type connection_kind add value 'crm'`), allow it in `apps/api/src/routes/connections.ts` (`KINDS`), list it in `apps/web/src/lib/providerCatalog.ts`, and render a section like the AI one on the Organization page. The hourly health check and the "connection stopped" email then cover it once its kind is added to the worker's `connectionHealth.ts` query.

## Add a background task

The worker runs one tick every five minutes (`apps/worker/src/index.ts`): add a line that calls your function (it should be safe to run twice and catch its own errors). For work triggered by a request, add a BullMQ queue in `queues.ts` and a `Worker` for it, and enqueue from the API.

## Send an alert to a phone

`apps/worker/src/pushBilling.ts` is the pattern: find who should hear (members of the organization, minus people whose preferences say no: `wantsAlert` in `packages/core/src/pushPrefs.ts`), build a payload (`title`, `body`, `url`, `tag`), and call `sendWebPush`. People turn alerts on from the bell menu and choose what they get under "Choose what you get" (`AlertSettingsDialog.tsx`): add a switch there and a column in `push_preferences` for each new kind.

## Switch a feature on per customer

Add a line to `ORG_FEATURES` in `packages/core/src/features.ts`. It appears as a column of switches on the platform console's Customers table. On the server, `await getOrgFeatures(db, orgId)`; in the browser, `useOrgFeatures(orgId)`. Everything is off until you switch it on.

## Send an email from the platform

`sendPlatformEmail` in `apps/api/src/platformEmail.ts` sends through your Resend account. Add a new wording key to the list in `routes/platformConsole.ts` if you want the operator to be able to edit it in the console.

## Rules of the road

- Run `pnpm -r build` after changing `packages/*`: the apps import their built output.
- Keep secrets out of the web app: only `NEXT_PUBLIC_*` reach the browser.
- Never return a stored key from the API: return a masked hint (see `connections.ts`).
- Every change to a table needs its policies in the same migration.
