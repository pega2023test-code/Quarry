import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { checkLevelSettings, resolveQuarrySettings, type SettingsLevel, type SettingsScope } from "@app/core";
import { createAdminClient, encryptCredentials, envelopeToRow, forgetPlatformCache, loadMasterKey } from "@app/db";
import { requireProjectWrite } from "../authz.js";
import { requirePlatformAdmin } from "./platformConsole.js";

/**
 * Quarry's settings, one level at a time (platform, plan, organization, project). Each level can only narrow what the level above
 * allows; the cascade is resolved by packages/core, so what the form shows as "allowed" is exactly what a job will get.
 *  - Organization and project levels run as the signed-in person: row-level security lets organization admins and project writers save.
 *  - Platform and plan levels, the platform's search and Apify keys, and the cost-versus-revenue view are platform administrators only.
 */

const body = z.object({ settings: z.record(z.string(), z.unknown()) });
const uuid = z.string().uuid();

async function stored(db: any, scope: SettingsScope, scopeId: string | null): Promise<Record<string, unknown> | null> {
  let q = db.from("quarry_settings").select("settings").eq("scope", scope);
  q = scopeId === null ? q.is("scope_id", null) : q.eq("scope_id", scopeId);
  const { data } = await q.maybeSingle();
  return (data as { settings: Record<string, unknown> } | null)?.settings ?? null;
}

async function planOf(admin: any, orgId: string): Promise<string | null> {
  const { data } = await admin.from("org_billing").select("plan_id").eq("org_id", orgId).maybeSingle();
  return (data as { plan_id: string | null } | null)?.plan_id ?? null;
}

/** The levels above `scope`, then the view of the settings as the level above leaves them (`inherited`) and with this level on top (`effective`). */
async function view(admin: any, scope: "platform" | "plan" | "org" | "project", ids: { orgId?: string; projectId?: string; planId?: string }, own: Record<string, unknown> | null) {
  const above: SettingsLevel[] = [];
  if (scope !== "platform") above.push({ scope: "platform", settings: await stored(admin, "platform", null) });
  if (scope === "org" || scope === "project") {
    const planId = await planOf(admin, ids.orgId!);
    if (planId) above.push({ scope: "plan", settings: await stored(admin, "plan", planId) });
  }
  if (scope === "project") above.push({ scope: "org", settings: await stored(admin, "org", ids.orgId!) });
  return { own: own ?? {}, inherited: resolveQuarrySettings(above), effective: resolveQuarrySettings([...above, { scope, settings: own }]) };
}

/** Replaces one level's settings. A missing row is created. Returns the DB error, if any. */
async function save(db: any, scope: SettingsScope, scopeId: string | null, settings: Record<string, unknown>, userId: string): Promise<unknown> {
  let q = db.from("quarry_settings").select("id").eq("scope", scope);
  q = scopeId === null ? q.is("scope_id", null) : q.eq("scope_id", scopeId);
  const { data: existing, error: readErr } = await q.maybeSingle();
  if (readErr) return readErr;
  const row = existing as { id: string } | null;
  const { error } = row
    ? await db.from("quarry_settings").update({ settings, updated_by: userId }).eq("id", row.id)
    : await db.from("quarry_settings").insert({ scope, scope_id: scopeId, settings, updated_by: userId });
  return error ?? null;
}

function checked(scope: SettingsScope, reply: FastifyReply, input: Record<string, unknown>): Record<string, unknown> | null {
  const { settings, problems } = checkLevelSettings(scope, input);
  if (problems.length) {
    reply.code(400).send({ error: "validation_error", message: problems.map((p) => p.message).join(" "), issues: problems });
    return null;
  }
  return settings;
}

function failed(req: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  if ((err as { code?: string } | null)?.code === "42501") return reply.code(403).send({ error: "forbidden", message: "You don't have permission to change these settings." });
  req.log.error({ err }, "quarry settings database error");
  return reply.code(500).send({ error: "internal_error", message: "Something went wrong. Please try again." });
}

// The platform's own keys for the search provider and Apify, stored encrypted in the existing vault, never returned.
const PLATFORM_KEYS = {
  serper: { key: "quarry_search_serper", provider: "serper", label: "Serper (web search)" },
  brave: { key: "quarry_search_brave", provider: "brave", label: "Brave Search" },
  apify: { key: "quarry_apify", provider: "apify", label: "Apify (hard-to-read pages)" },
} as const;
type PlatformKeyName = keyof typeof PLATFORM_KEYS;

export const quarrySettingsRoutes: FastifyPluginAsync = async (app) => {
  // ---- organization ----
  app.get("/orgs/:orgId/quarry/settings", async (req, reply) => {
    const { orgId } = z.object({ orgId: uuid }).parse(req.params);
    const { data: org } = await req.supabase.from("organizations").select("id").eq("id", orgId).maybeSingle();
    if (!org) return reply.code(404).send({ error: "not_found", message: "We couldn't find that." });
    const { data } = await req.supabase.from("quarry_settings").select("settings").eq("scope", "org").eq("scope_id", orgId).maybeSingle();
    return view(createAdminClient(), "org", { orgId }, (data as { settings: Record<string, unknown> } | null)?.settings ?? null);
  });

  app.put("/orgs/:orgId/quarry/settings", async (req, reply) => {
    const { orgId } = z.object({ orgId: uuid }).parse(req.params);
    const settings = checked("org", reply, body.parse(req.body).settings);
    if (!settings) return reply;
    const err = await save(req.supabase, "org", orgId, settings, req.userId!); // row-level security: owners and admins only
    if (err) return failed(req, reply, err);
    return view(createAdminClient(), "org", { orgId }, settings);
  });

  // ---- project ----
  app.get("/projects/:projectId/quarry/settings", async (req, reply) => {
    const { projectId } = z.object({ projectId: uuid }).parse(req.params);
    const { data: project } = await req.supabase.from("projects").select("id, org_id").eq("id", projectId).maybeSingle();
    if (!project) return reply.code(404).send({ error: "not_found", message: "We couldn't find that." });
    const { data } = await req.supabase.from("quarry_settings").select("settings").eq("scope", "project").eq("scope_id", projectId).maybeSingle();
    return view(createAdminClient(), "project", { orgId: (project as { org_id: string }).org_id, projectId }, (data as { settings: Record<string, unknown> } | null)?.settings ?? null);
  });

  app.put("/projects/:projectId/quarry/settings", async (req, reply) => {
    const { projectId } = z.object({ projectId: uuid }).parse(req.params);
    const { data: project } = await req.supabase.from("projects").select("id, org_id").eq("id", projectId).maybeSingle();
    if (!project) return reply.code(404).send({ error: "not_found", message: "We couldn't find that." });
    if (!(await requireProjectWrite(req, reply, projectId))) return reply;
    const settings = checked("project", reply, body.parse(req.body).settings);
    if (!settings) return reply;
    const err = await save(req.supabase, "project", projectId, settings, req.userId!);
    if (err) return failed(req, reply, err);
    return view(createAdminClient(), "project", { orgId: (project as { org_id: string }).org_id, projectId }, settings);
  });

  // ---- platform and plan (platform administrators) ----
  app.get("/platform/quarry/settings", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const db = createAdminClient();
    const { data: plans } = await db.from("billing_plans").select("id, key, name, is_trial, active").order("sort");
    const platform = await stored(db, "platform", null);
    const planList = [];
    for (const p of (plans as { id: string; key: string; name: string; is_trial: boolean; active: boolean }[] | null) ?? []) {
      planList.push({ ...p, ...(await view(db, "plan", { planId: p.id }, await stored(db, "plan", p.id))) });
    }
    return { platform: await view(db, "platform", {}, platform), plans: planList };
  });

  app.put("/platform/quarry/settings", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const settings = checked("platform", reply, body.parse(req.body).settings);
    if (!settings) return reply;
    const db = createAdminClient();
    const err = await save(db, "platform", null, settings, req.userId!);
    if (err) return failed(req, reply, err);
    return view(db, "platform", {}, settings);
  });

  app.put("/platform/quarry/plans/:planId/settings", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const { planId } = z.object({ planId: uuid }).parse(req.params);
    const settings = checked("plan", reply, body.parse(req.body).settings);
    if (!settings) return reply;
    const db = createAdminClient();
    const { data: plan } = await db.from("billing_plans").select("id").eq("id", planId).maybeSingle();
    if (!plan) return reply.code(404).send({ error: "not_found", message: "We couldn't find that plan." });
    const err = await save(db, "plan", planId, settings, req.userId!);
    if (err) return failed(req, reply, err);
    return view(db, "plan", { planId }, settings);
  });

  // ---- the platform's search and Apify keys ----
  app.get("/platform/quarry/keys", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const { data } = await createAdminClient().from("platform_credentials").select("key, updated_at").in("key", Object.values(PLATFORM_KEYS).map((k) => k.key));
    const rows = new Map(((data as { key: string; updated_at: string }[] | null) ?? []).map((r) => [r.key, r.updated_at]));
    return { keys: (Object.entries(PLATFORM_KEYS) as [PlatformKeyName, (typeof PLATFORM_KEYS)[PlatformKeyName]][]).map(([name, k]) => ({ name, label: k.label, set: rows.has(k.key), updatedAt: rows.get(k.key) ?? null })) };
  });

  app.put("/platform/quarry/keys/:name", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const { name } = z.object({ name: z.enum(Object.keys(PLATFORM_KEYS) as [PlatformKeyName, ...PlatformKeyName[]]) }).parse(req.params);
    const { apiKey } = z.object({ apiKey: z.string().trim().min(8).max(500) }).parse(req.body);
    const envelope = encryptCredentials(JSON.stringify({ apiKey }), loadMasterKey(process.env.CREDENTIAL_VAULT_MASTER_KEY));
    const { error } = await createAdminClient()
      .from("platform_credentials")
      .upsert({ key: PLATFORM_KEYS[name].key, provider: PLATFORM_KEYS[name].provider, ...envelopeToRow(envelope), updated_by: req.userId, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) return failed(req, reply, error);
    forgetPlatformCache();
    return { ok: true };
  });

  app.delete("/platform/quarry/keys/:name", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const { name } = z.object({ name: z.enum(Object.keys(PLATFORM_KEYS) as [PlatformKeyName, ...PlatformKeyName[]]) }).parse(req.params);
    const { error } = await createAdminClient().from("platform_credentials").delete().eq("key", PLATFORM_KEYS[name].key);
    if (error) return failed(req, reply, error);
    forgetPlatformCache();
    return { ok: true };
  });

  // One search's running cost, for the evaluation kit (cost per qualified lead).
  app.get("/platform/quarry/jobs/:id/cost", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { data, error } = await createAdminClient().from("quarry_cost_ledger").select("kind, total").eq("job_id", id).limit(50_000);
    if (error) return failed(req, reply, error);
    const byKind: Record<string, number> = {};
    for (const r of (data as { kind: string; total: number }[] | null) ?? []) byKind[r.kind] = (byKind[r.kind] ?? 0) + Number(r.total);
    const round = (n: number) => Math.round(n * 1e6) / 1e6;
    return { total: round(Object.values(byKind).reduce((a, b) => a + b, 0)), byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, round(v)])) };
  });

  // ---- what Quarry cost to run against what customers paid ----
  app.get("/platform/quarry/costs", async (req, reply) => {
    if (!(await requirePlatformAdmin(req, reply))) return reply;
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const db = createAdminClient();
    const [ledger, orders, jobs, orgs] = await Promise.all([
      db.from("quarry_cost_ledger").select("org_id, kind, total").gte("created_at", since).limit(50_000),
      db.from("payment_orders").select("org_id, amount_inr").eq("status", "paid").gte("paid_at", since).limit(50_000),
      db.from("quarry_jobs").select("org_id, leads_qualified, credits_used, status").gte("created_at", since).limit(50_000),
      db.from("organizations").select("id, name"),
    ]);
    if (ledger.error || orders.error || jobs.error) return failed(req, reply, ledger.error ?? orders.error ?? jobs.error);

    type Row = { orgId: string; name: string; cost: number; revenue: number; jobs: number; qualifiedLeads: number; creditsUsed: number };
    const names = new Map(((orgs.data as { id: string; name: string }[] | null) ?? []).map((o) => [o.id, o.name]));
    const byOrg = new Map<string, Row>();
    const row = (orgId: string): Row => {
      let r = byOrg.get(orgId);
      if (!r) byOrg.set(orgId, (r = { orgId, name: names.get(orgId) ?? "Unknown", cost: 0, revenue: 0, jobs: 0, qualifiedLeads: 0, creditsUsed: 0 }));
      return r;
    };
    const byKind: Record<string, number> = {};
    for (const l of (ledger.data as { org_id: string; kind: string; total: number }[] | null) ?? []) {
      row(l.org_id).cost += Number(l.total);
      byKind[l.kind] = (byKind[l.kind] ?? 0) + Number(l.total);
    }
    for (const o of (orders.data as { org_id: string; amount_inr: number }[] | null) ?? []) row(o.org_id).revenue += Number(o.amount_inr);
    for (const j of (jobs.data as { org_id: string; leads_qualified: number; credits_used: number }[] | null) ?? []) {
      const r = row(j.org_id);
      r.jobs += 1;
      r.qualifiedLeads += j.leads_qualified;
      r.creditsUsed += j.credits_used;
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    const organizations = [...byOrg.values()].map((r) => ({ ...r, cost: round(r.cost), revenue: round(r.revenue), costPerQualifiedLead: r.qualifiedLeads ? round(r.cost / r.qualifiedLeads) : null })).sort((a, b) => b.cost - a.cost).slice(0, 100);
    const totals = organizations.reduce((t, r) => ({ cost: t.cost + r.cost, revenue: t.revenue + r.revenue, jobs: t.jobs + r.jobs, qualifiedLeads: t.qualifiedLeads + r.qualifiedLeads }), { cost: 0, revenue: 0, jobs: 0, qualifiedLeads: 0 });
    return {
      days,
      totals: { ...totals, cost: round(totals.cost), revenue: round(totals.revenue), costPerQualifiedLead: totals.qualifiedLeads ? round(totals.cost / totals.qualifiedLeads) : null },
      byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, round(v)])),
      organizations,
    };
  });
};
