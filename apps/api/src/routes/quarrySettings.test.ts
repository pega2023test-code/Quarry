import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "../test/supabaseMock.js";

const ORG = "22222222-2222-4222-8222-222222222222";
const PROJ = "11111111-1111-4111-8111-111111111111";
const PLAN = "33333333-3333-4333-8333-333333333333";

const h = vi.hoisted(() => ({
  admin: null as unknown as SupabaseMock,
  user: null as unknown as SupabaseMock,
  isPlatformAdmin: true,
  canWrite: true,
  isMember: true,
  rls: "ok" as "ok" | "denied",
  stored: {} as Record<string, Record<string, unknown>>, // "scope:scope_id" -> settings
  planId: "33333333-3333-4333-8333-333333333333" as string | null,
  ledger: [] as unknown[],
  orders: [] as unknown[],
  jobs: [] as unknown[],
}));
vi.mock("@app/db", async (orig) => ({ ...(await orig<typeof import("@app/db")>()), createAdminClient: () => h.admin, createAnonClient: () => h.user }));
vi.mock("../platformEmail.js", () => ({ sendPlatformEmail: async () => undefined }));
const { buildApp } = await import("../app.js");

const headers = { authorization: "Bearer tok" };
const key = (op: QueryOp) => {
  const scope = op.filters.find((f) => f[1] === "scope")?.[2];
  const id = op.filters.find((f) => f[1] === "scope_id");
  return `${scope}:${id ? (id[0] === "is" ? "" : id[2]) : ""}`;
};
const settingsQuery = (op: QueryOp) => {
  if (op.op === "select") {
    const s = h.stored[key(op)];
    return { data: s ? { id: "row", settings: s } : null };
  }
  if (h.rls === "denied") return { error: { code: "42501", message: "new row violates row-level security policy" } };
  if (op.op === "insert") {
    const p = op.payload as { scope: string; scope_id: string | null; settings: Record<string, unknown> };
    h.stored[`${p.scope}:${p.scope_id ?? ""}`] = p.settings;
  } else if (op.op === "update") {
    h.stored[[...Object.keys(h.stored)][0] ?? "x"] = (op.payload as { settings: Record<string, unknown> }).settings;
  }
  return { data: null };
};

let app: FastifyInstance;
beforeEach(async () => {
  process.env.CREDENTIAL_VAULT_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
  h.isPlatformAdmin = true;
  h.canWrite = true;
  h.isMember = true;
  h.rls = "ok";
  h.stored = {};
  h.planId = PLAN;
  h.ledger = [];
  h.orders = [];
  h.jobs = [];
  const base = (op: QueryOp) => {
    if (op.table === "quarry_settings") return settingsQuery(op);
    if (op.table === "org_billing") return { data: { plan_id: h.planId } };
    if (op.table === "billing_plans") return { data: [{ id: PLAN, key: "basic", name: "Basic", is_trial: false, active: true }] };
    if (op.table === "quarry_cost_ledger") return { data: h.ledger };
    if (op.table === "payment_orders") return { data: h.orders };
    if (op.table === "quarry_jobs") return { data: h.jobs };
    if (op.table === "organizations") return { data: [{ id: ORG, name: "Acme" }] };
    return undefined;
  };
  h.admin = createSupabaseMock({ users: { tok: { id: "u1", email: "u@x.com" } }, query: base });
  h.user = createSupabaseMock({
    rpc: (name) => (name === "is_platform_admin" ? { data: h.isPlatformAdmin } : name === "can_write_project" ? { data: h.canWrite } : undefined),
    query: (op: QueryOp) => {
      if (op.table === "organizations") return { data: h.isMember ? { id: ORG } : null };
      if (op.table === "projects") return { data: h.isMember ? { id: PROJ, org_id: ORG } : null };
      return base(op);
    },
  });
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
});

const get = (url: string) => app.inject({ method: "GET", url: `/v1${url}`, headers });
const put = (url: string, payload: object) => app.inject({ method: "PUT", url: `/v1${url}`, headers, payload });
const del = (url: string) => app.inject({ method: "DELETE", url: `/v1${url}`, headers });

describe("organization settings", () => {
  it("shows what the plan allows (inherited) and what this organization has chosen", async () => {
    h.stored["platform:"] = { maxPagesPerJob: 200 };
    h.stored[`plan:${PLAN}`] = { maxPagesPerJob: 80 };
    h.stored[`org:${ORG}`] = { maxPagesPerJob: 500 }; // tries to go above the plan
    const res = await get(`/orgs/${ORG}/quarry/settings`);
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.own).toEqual({ maxPagesPerJob: 500 });
    expect(b.inherited.maxPagesPerJob).toBe(80);
    expect(b.effective.maxPagesPerJob).toBe(80); // cut back to the plan's cap
  });

  it("saves valid settings and tells the form the result", async () => {
    const res = await put(`/orgs/${ORG}/quarry/settings`, { settings: { maxPagesPerJob: 40, schedulingAllowed: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json().effective).toMatchObject({ maxPagesPerJob: 40, schedulingAllowed: false });
    expect(h.stored[`org:${ORG}`]).toEqual({ maxPagesPerJob: 40, schedulingAllowed: false });
  });

  it("refuses pricing, unknown settings and bad values, in plain words, and saves nothing", async () => {
    const res = await put(`/orgs/${ORG}/quarry/settings`, { settings: { creditsPerQualifiedLead: 0, maxPagesPerJob: "lots", mystery: 1 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain("Credits per qualified lead can only be changed by the platform.");
    expect(res.json().message).toContain("Pages per search is not a valid value.");
    expect(h.stored[`org:${ORG}`]).toBeUndefined();
  });

  it("is a 403 for someone who is not an owner or admin (row-level security says no)", async () => {
    h.rls = "denied";
    const res = await put(`/orgs/${ORG}/quarry/settings`, { settings: { maxPagesPerJob: 40 } });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toMatch(/row-level/);
  });

  it("is a 404 for an organization the person is not in", async () => {
    h.isMember = false;
    expect((await get(`/orgs/${ORG}/quarry/settings`)).statusCode).toBe(404);
  });
});

describe("project settings", () => {
  it("narrows on top of the organization, plan and platform", async () => {
    h.stored[`org:${ORG}`] = { maxLeadsPerJob: 60 };
    const res = await put(`/projects/${PROJ}/quarry/settings`, { settings: { maxLeadsPerJob: 90, qualifiedScoreThreshold: 75 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().inherited.maxLeadsPerJob).toBe(60);
    expect(res.json().effective).toMatchObject({ maxLeadsPerJob: 60, qualifiedScoreThreshold: 75 });
  });

  it("needs write access to the project", async () => {
    h.canWrite = false;
    expect((await put(`/projects/${PROJ}/quarry/settings`, { settings: { maxLeadsPerJob: 5 } })).statusCode).toBe(403);
    expect(h.stored[`project:${PROJ}`]).toBeUndefined();
  });
});

describe("platform and plan settings", () => {
  it("are for platform administrators only", async () => {
    h.isPlatformAdmin = false;
    expect((await get("/platform/quarry/settings")).statusCode).toBe(403);
    expect((await put("/platform/quarry/settings", { settings: {} })).statusCode).toBe(403);
    expect((await put(`/platform/quarry/plans/${PLAN}/settings`, { settings: {} })).statusCode).toBe(403);
    expect((await get("/platform/quarry/keys")).statusCode).toBe(403);
    expect((await get("/platform/quarry/costs")).statusCode).toBe(403);
  });

  it("lets the platform set limits and pricing, and a plan override pricing and narrow limits", async () => {
    expect((await put("/platform/quarry/settings", { settings: { maxPagesPerJob: 300, creditsPerQualifiedLead: 2, fetchBackends: ["http", "browser", "apify"] } })).statusCode).toBe(200);
    const res = await put(`/platform/quarry/plans/${PLAN}/settings`, { settings: { creditsPerQualifiedLead: 3, maxPagesPerJob: 100, fetchBackends: ["http"] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().effective).toMatchObject({ creditsPerQualifiedLead: 3, maxPagesPerJob: 100, fetchBackends: ["http"] });
    const all = (await get("/platform/quarry/settings")).json();
    expect(all.platform.effective.maxPagesPerJob).toBe(300);
    expect(all.plans[0]).toMatchObject({ key: "basic" });
  });

  it("is a 404 for a plan that does not exist", async () => {
    h.admin = createSupabaseMock({ users: { tok: { id: "u1", email: "u@x.com" } }, query: (op) => (op.table === "billing_plans" ? { data: null } : undefined) });
    expect((await put(`/platform/quarry/plans/${PLAN}/settings`, { settings: {} })).statusCode).toBe(404);
  });
});

describe("the platform's search and Apify keys", () => {
  it("lists which are set without ever returning a key", async () => {
    const res = await get("/platform/quarry/keys");
    expect(res.statusCode).toBe(200);
    expect(res.json().keys.map((k: { name: string }) => k.name)).toEqual(["serper", "brave", "apify"]);
    expect(JSON.stringify(res.json())).not.toMatch(/apiKey|encrypted/);
  });

  it("stores a key encrypted, under the name the engine looks it up by", async () => {
    const res = await put("/platform/quarry/keys/serper", { apiKey: "serper-secret-key-123" });
    expect(res.statusCode).toBe(200);
    const op = h.admin.log.find((o) => o.table === "platform_credentials" && o.op === "upsert")!;
    const payload = op.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ key: "quarry_search_serper", provider: "serper" });
    expect(JSON.stringify(payload)).not.toContain("serper-secret-key-123");
    expect(payload.encrypted_credentials).toBeTruthy();
  });

  it("refuses unknown key names and too-short keys, and can remove one", async () => {
    expect((await put("/platform/quarry/keys/mystery", { apiKey: "long-enough-key" })).statusCode).toBe(400);
    expect((await put("/platform/quarry/keys/apify", { apiKey: "x" })).statusCode).toBe(400);
    expect((await del("/platform/quarry/keys/apify")).statusCode).toBe(200);
    expect(h.admin.log.some((o) => o.table === "platform_credentials" && o.op === "delete" && o.filters.some((f) => f[2] === "quarry_apify"))).toBe(true);
  });
});

describe("one search's cost", () => {
  const JOB = "44444444-4444-4444-8444-444444444444";
  it("adds up that search's ledger, for platform administrators only", async () => {
    h.ledger = [{ kind: "page_fetch", total: 1.25 }, { kind: "page_fetch", total: 0.75 }, { kind: "llm_input_tokens", total: 0.5 }];
    const res = await get(`/platform/quarry/jobs/${JOB}/cost`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ total: 2.5, byKind: { page_fetch: 2, llm_input_tokens: 0.5 } });
    expect(h.admin.log.find((o) => o.table === "quarry_cost_ledger")!.filters).toContainEqual(["eq", "job_id", JOB]);
    h.isPlatformAdmin = false;
    expect((await get(`/platform/quarry/jobs/${JOB}/cost`)).statusCode).toBe(403);
  });
});

describe("cost against revenue", () => {
  it("adds up the ledger, payments and jobs per organization", async () => {
    h.ledger = [{ org_id: ORG, kind: "page_fetch", total: 2.5 }, { org_id: ORG, kind: "llm_input_tokens", total: 1.5 }];
    h.orders = [{ org_id: ORG, amount_inr: 2500 }];
    h.jobs = [{ org_id: ORG, leads_qualified: 8, credits_used: 8 }, { org_id: ORG, leads_qualified: 2, credits_used: 5 }];
    const res = await get("/platform/quarry/costs?days=7");
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.days).toBe(7);
    expect(b.totals).toEqual({ cost: 4, revenue: 2500, jobs: 2, qualifiedLeads: 10, costPerQualifiedLead: 0.4 });
    expect(b.byKind).toEqual({ page_fetch: 2.5, llm_input_tokens: 1.5 });
    expect(b.organizations[0]).toMatchObject({ name: "Acme", cost: 4, revenue: 2500, creditsUsed: 13, costPerQualifiedLead: 0.4 });
  });
});
