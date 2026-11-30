import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { QUARRY_DEFAULTS } from "@app/core";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "../test/supabaseMock.js";
import { resetActorLimitsForTests } from "../userRateLimit.js";

const P = "11111111-1111-4111-8111-111111111111";
const J = "22222222-2222-4222-8222-222222222222";
const PLAN = "33333333-3333-4333-8333-333333333333";
const Q1 = "44444444-4444-4444-8444-444444444444";

const h = vi.hoisted(() => ({
  admin: null as unknown as SupabaseMock,
  user: null as unknown as SupabaseMock,
  canWrite: true,
  project: null as Record<string, unknown> | null,
  job: null as Record<string, any> | null,
  plan: null as Record<string, any> | null,
  quota: "ok" as string,
  queued: [] as { queue: string; jobId: string }[],
  queueFails: false,
  settings: {} as Record<string, unknown>,
  billing: { balance: 3 } as Record<string, unknown>,
  leads: [] as unknown[],
  sources: [] as unknown[],
  rpcs: [] as string[],
  webhook: { ok: true, status: 200 } as { ok: boolean; status: number } | "unsafe" | "down",
  webhookCalls: [] as { url: string; body: string; method: string }[],
}));

vi.mock("@app/db", async (orig) => ({ ...(await orig<typeof import("@app/db")>()), createAdminClient: () => h.admin, createAnonClient: () => h.user }));
vi.mock("@app/providers", async (orig) => {
  const real = await orig<typeof import("@app/providers")>();
  return {
    ...real,
    safeFetch: async (url: string, opts: { method: string; body: string }) => {
      h.webhookCalls.push({ url, body: opts.body, method: opts.method });
      if (h.webhook === "unsafe") throw new real.UnsafeUrlError("private");
      if (h.webhook === "down") throw new Error("ECONNREFUSED 10.0.0.9");
      return { ...h.webhook, contentType: null, body: Buffer.alloc(0) };
    },
  };
});
vi.mock("../quarryQueue.js", () => ({
  UNDERSTAND_QUEUE: "quarry-understand",
  RUN_QUEUE: "quarry-run",
  enqueueQuarry: async (queue: string, jobId: string) => {
    if (h.queueFails) throw new Error("redis down: connect ECONNREFUSED 10.1.2.3:6379");
    h.queued.push({ queue, jobId });
  },
}));
vi.mock("../quarry/settings.js", async () => {
  const core = await import("@app/core");
  return { loadQuarrySettings: async (_db: unknown, _o: string, _p: string, jobLevel?: Record<string, unknown>) => core.resolveQuarrySettings([{ scope: "platform", settings: h.settings }, { scope: "job", settings: jobLevel ?? null }]) };
});
vi.mock("../platformEmail.js", () => ({ sendPlatformEmail: async () => undefined }));
const { buildApp } = await import("../app.js");

const headers = { authorization: "Bearer tok" };
const post = (url: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers, payload: payload as object });
const put = (url: string, payload: unknown) => app.inject({ method: "PUT", url, headers, payload: payload as object });
const get = (url: string) => app.inject({ method: "GET", url, headers });

function jobRow(over: Record<string, unknown> = {}) {
  return { id: J, brief_id: "b1", project_id: P, org_id: "o1", status: "awaiting_approval", use_case: "company_leads", instruction: "find dairy distributors", current_plan_id: PLAN, credits_reserved: 0, settings_snapshot: { secret: "internal" }, ...over };
}
function planRow(over: Record<string, unknown> = {}) {
  return {
    id: PLAN, job_id: J, version: 1, estimated_credits: 40, created_by: null,
    plan: {
      use_case: "company_leads", summary: "s", segments: [{ id: "a", name: "A", reason: "r", rank: 1, accepted: true }],
      columns: [{ key: "company_name", label: "Company", type: "text", description: "", required: true, from_enrichment: false }, { key: "work_email", label: "Email", type: "email", description: "", required: false, from_enrichment: true }],
      queries: ["dairy india"], page_budget: 50, target_leads: 40, expected_leads: 15, estimated_credits: 40,
    },
    ...over,
  };
}

/** The job a conditional update sees: it only "wins" when the job is still in one of the states the update asked for. */
function jobUpdate(op: QueryOp) {
  const inStates = op.filters.find((f) => f[0] === "in" && f[1] === "status")?.[2] as string[] | undefined;
  if (inStates && h.job && !inStates.includes(h.job.status)) return { data: [] };
  if (h.job) Object.assign(h.job, op.payload);
  return { data: [{ id: J }] };
}

let app: FastifyInstance;
beforeEach(async () => {
  resetActorLimitsForTests();
  h.canWrite = true;
  h.project = { id: P, org_id: "o1" };
  h.job = jobRow();
  h.plan = planRow();
  h.quota = "ok";
  h.queued = [];
  h.queueFails = false;
  h.settings = {};
  h.billing = { balance: 3 };
  h.leads = [];
  h.sources = [];
  h.webhook = { ok: true, status: 200 };
  h.webhookCalls = [];
  h.admin = createSupabaseMock({
    users: { tok: { id: "u1", email: "u@x.com" } },
    rpc: (name) => (name === "reserve_quarry_credits" ? { data: h.quota } : name === "settle_quarry_credits" ? { data: 5 } : undefined),
    query: (op: QueryOp) => {
      if (op.table === "quarry_jobs" && op.op === "update") return jobUpdate(op);
      if (op.table === "quarry_jobs" && op.op === "insert") return { data: { id: "55555555-5555-4555-8555-555555555555" } };
      if (op.table === "quarry_plans" && op.op === "select") return { data: h.plan };
      if (op.table === "quarry_plans" && op.op === "insert") return { data: { id: "66666666-6666-4666-8666-666666666666", ...(op.payload as object) } };
      if (op.table === "org_billing") return { data: h.billing };
      if (op.table === "quarry_briefs") return { data: { text: "original brief" } };
      return undefined;
    },
  });
  h.user = createSupabaseMock({
    rpc: (name) => (name === "can_write_project" ? { data: h.canWrite } : undefined),
    query: (op: QueryOp) => {
      if (op.table === "projects") return { data: h.project };
      if (op.table === "quarry_briefs" && op.op === "insert") return { data: { id: "b1" } };
      if (op.table === "quarry_jobs") return { data: op.single ? h.job : [h.job], count: 1 };
      if (op.table === "quarry_plans") return { data: h.plan };
      if (op.table === "quarry_questions") return { data: [{ id: Q1, question: "Which region?", round: 1, answer: null }] };
      if (op.table === "quarry_leads") return { data: h.leads, count: h.leads.length };
      if (op.table === "quarry_lead_sources") return { data: h.sources };
      return undefined;
    },
  });
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
});

const adminOps = (table: string, op?: string) => h.admin.log.filter((o) => o.table === table && (!op || o.op === op));
const rpcs = (name: string) => h.admin.rpcLog.filter((r) => r.name === name);

describe("starting a search", () => {
  it("creates the brief and the job and queues the job id only", async () => {
    const res = await post(`/v1/projects/${P}/quarry/briefs`, { text: "I make milk chillers and want dairy distributors in Gujarat" });
    expect(res.statusCode).toBe(201);
    expect(h.queued).toEqual([{ queue: "quarry-understand", jobId: "55555555-5555-4555-8555-555555555555" }]);
    expect(JSON.stringify(h.queued)).not.toContain("milk chillers"); // no user data in the queue
    const job = adminOps("quarry_jobs", "insert")[0]!.payload as Record<string, unknown>;
    expect(job).toMatchObject({ project_id: P, status: "understanding", created_by: "u1" });
  });

  it("is a 404 for a project the person cannot see, and a 403 for a viewer", async () => {
    h.project = null;
    expect((await post(`/v1/projects/${P}/quarry/briefs`, { text: "dairy distributors in Gujarat please" })).statusCode).toBe(404);
    h.project = { id: P, org_id: "o1" };
    h.canWrite = false;
    const res = await post(`/v1/projects/${P}/quarry/briefs`, { text: "dairy distributors in Gujarat please" });
    expect(res.statusCode).toBe(403);
    expect(adminOps("quarry_jobs")).toHaveLength(0);
  });

  it("asks for a little more when the brief is too short", async () => {
    const res = await post(`/v1/projects/${P}/quarry/briefs`, { text: "dairy" });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/a little more/);
  });

  it("says so in plain words, and marks the job failed, when the queue is down", async () => {
    h.queueFails = true;
    const res = await post(`/v1/projects/${P}/quarry/briefs`, { text: "dairy distributors in Gujarat please" });
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toMatch(/redis|ECONNREFUSED|10\.1\.2\.3/i);
    expect(adminOps("quarry_jobs", "update")[0]!.payload).toMatchObject({ status: "failed" });
  });
});

describe("reading a job", () => {
  it("returns the job, its plan and its questions, without internal settings", async () => {
    const res = await get(`/v1/quarry/jobs/${J}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.job.id).toBe(J);
    expect(body.job.settings_snapshot).toBeUndefined();
    expect(body.plan.version).toBe(1);
    expect(body.questions).toHaveLength(1);
  });

  it("is a 404 for a job the person cannot see", async () => {
    h.job = null;
    expect((await get(`/v1/quarry/jobs/${J}`)).statusCode).toBe(404);
  });

  it("lists a project's jobs, paged", async () => {
    const res = await get(`/v1/projects/${P}/quarry/jobs?limit=10&offset=20`);
    expect(res.statusCode).toBe(200);
    const op = h.user.log.find((o) => o.table === "quarry_jobs")!;
    expect(op.range).toEqual([20, 29]);
    expect(op.filters).toContainEqual(["eq", "project_id", P]);
  });

  it("filters, sorts and attaches sources to leads", async () => {
    h.leads = [{ id: "L1", fields: { company_name: "Acme" }, fit_score: 90, qualified: true }];
    h.sources = [{ lead_id: "L1", field: "company_name", url: "https://acme.test", evidence: "Acme Dairy Ltd", confidence: 0.9 }];
    const res = await get(`/v1/quarry/jobs/${J}/leads?qualified=true&minFit=60&q=Acme&limit=5`);
    expect(res.statusCode).toBe(200);
    expect(res.json().leads[0].sources.company_name[0]).toEqual({ url: "https://acme.test", evidence: "Acme Dairy Ltd", confidence: 0.9 });
    const op = h.user.log.find((o) => o.table === "quarry_leads")!;
    expect(op.filters).toEqual(expect.arrayContaining([["eq", "job_id", J], ["eq", "qualified", true], ["gte", "fit_score", 60], ["ilike", "fingerprint", "%acme%"]]));
  });

  it("does not let a search term inject filter syntax", async () => {
    await get(`/v1/quarry/jobs/${J}/leads?q=${encodeURIComponent("x%,fit_score.gt.0)")}`);
    const op = h.user.log.find((o) => o.table === "quarry_leads")!;
    const like = op.filters.find((f) => f[0] === "ilike")![2] as string;
    expect(like).not.toMatch(/[,()]/);
  });
});

describe("answering questions", () => {
  beforeEach(() => {
    h.job = jobRow({ status: "awaiting_input", current_plan_id: null });
  });

  it("saves the answers for this job and sends it back to be understood again", async () => {
    const res = await post(`/v1/quarry/jobs/${J}/answers`, { answers: [{ questionId: Q1, answer: "Only Gujarat" }] });
    expect(res.statusCode).toBe(200);
    const upd = adminOps("quarry_questions", "update")[0]!;
    expect(upd.payload).toMatchObject({ answer: "Only Gujarat", answered_by: "u1" });
    expect(upd.filters).toEqual(expect.arrayContaining([["eq", "id", Q1], ["eq", "job_id", J]]));
    expect(h.job!.status).toBe("understanding");
    expect(h.queued).toEqual([{ queue: "quarry-understand", jobId: J }]);
  });

  it("refuses when the search is not waiting for answers, or the person may not write", async () => {
    h.job = jobRow({ status: "running" });
    expect((await post(`/v1/quarry/jobs/${J}/answers`, { answers: [{ questionId: Q1, answer: "x" }] })).statusCode).toBe(409);
    h.job = jobRow({ status: "awaiting_input" });
    h.canWrite = false;
    expect((await post(`/v1/quarry/jobs/${J}/answers`, { answers: [{ questionId: Q1, answer: "x" }] })).statusCode).toBe(403);
    expect(adminOps("quarry_questions")).toHaveLength(0);
  });

  it("puts the job back to waiting if it cannot be queued", async () => {
    h.queueFails = true;
    const res = await post(`/v1/quarry/jobs/${J}/answers`, { answers: [{ questionId: Q1, answer: "x" }] });
    expect(res.statusCode).toBe(503);
    expect(h.job!.status).toBe("awaiting_input");
  });
});

describe("editing the plan", () => {
  it("saves a new version, re-estimated and cut to the plan's limits", async () => {
    h.settings = { maxLeadsPerJob: 30, maxPagesPerJob: 80 };
    const res = await put(`/v1/quarry/jobs/${J}/plan`, { pageBudget: 500, targetLeads: 500, queries: ["dairy gujarat", "dairy gujarat", "milk co-operative"] });
    expect(res.statusCode).toBe(200);
    const ins = adminOps("quarry_plans", "insert")[0]!.payload as { version: number; estimated_credits: number; plan: Record<string, any> };
    expect(ins.version).toBe(2);
    expect(ins.plan).toMatchObject({ page_budget: 80, target_leads: 30, expected_leads: 24, estimated_credits: 30 });
    expect(ins.plan.queries).toEqual(["dairy gujarat", "milk co-operative"]);
    expect(h.job!.current_plan_id).toBe("66666666-6666-4666-8666-666666666666");
  });

  it("lets the person edit segments and columns, but never switch off 'contact details come from a provider'", async () => {
    const res = await put(`/v1/quarry/jobs/${J}/plan`, {
      segments: [{ id: "a", name: "Dairy co-ops", reason: "Big buyers", accepted: true }, { id: "custom", name: "My own", reason: "", accepted: false }],
      columns: [{ key: "company_name", label: "Company" }, { key: "work_email", label: "Email", type: "email" }, { key: "notes", label: "Notes" }, { key: "notes", label: "Dupe" }],
    });
    expect(res.statusCode).toBe(200);
    const plan = (adminOps("quarry_plans", "insert")[0]!.payload as { plan: Record<string, any> }).plan;
    expect(plan.segments.map((s: { id: string; accepted: boolean }) => [s.id, s.accepted])).toEqual([["a", true], ["custom", false]]);
    expect(plan.columns.map((c: { key: string }) => c.key)).toEqual(["company_name", "work_email", "notes"]);
    expect(plan.columns.find((c: { key: string }) => c.key === "work_email").from_enrichment).toBe(true);
  });

  it("needs at least one segment kept, valid column names, and a plan that is still waiting", async () => {
    expect((await put(`/v1/quarry/jobs/${J}/plan`, { segments: [{ id: "a", name: "A", accepted: false }] })).statusCode).toBe(400);
    expect((await put(`/v1/quarry/jobs/${J}/plan`, { columns: [{ key: "Bad Key", label: "x" }] })).statusCode).toBe(400);
    h.job = jobRow({ status: "running" });
    expect((await put(`/v1/quarry/jobs/${J}/plan`, { pageBudget: 10 })).statusCode).toBe(409);
    h.job = jobRow();
    h.canWrite = false;
    expect((await put(`/v1/quarry/jobs/${J}/plan`, { pageBudget: 10 })).statusCode).toBe(403);
  });
});

describe("approving", () => {
  it("reserves the plan's credits, freezes the limits and queues the run", async () => {
    const res = await post(`/v1/quarry/jobs/${J}/approve`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "queued", creditsReserved: 40 });
    expect(rpcs("reserve_quarry_credits")[0]!.args).toEqual({ p_org: "o1", p_job: J, p_amount: 40 });
    expect(h.queued).toEqual([{ queue: "quarry-run", jobId: J }]);
    expect(h.job!.status).toBe("queued");
    expect((h.job!.settings_snapshot as Record<string, number>).maxPagesPerJob).toBe(50);
    expect((h.job!.settings_snapshot as Record<string, number>).maxLeadsPerJob).toBe(40);
    expect(h.job!.settings_snapshot).not.toHaveProperty("unitCosts"); // the operator's costs are not stored where members can read them
  });

  it("will not approve twice: only one click wins and only one reservation is made", async () => {
    const first = await post(`/v1/quarry/jobs/${J}/approve`);
    const second = await post(`/v1/quarry/jobs/${J}/approve`);
    expect([first.statusCode, second.statusCode]).toEqual([200, 409]);
    expect(rpcs("reserve_quarry_credits")).toHaveLength(1);
    expect(h.queued).toHaveLength(1);
  });

  it("refuses in plain words when the credits are not there, and leaves the plan waiting", async () => {
    h.quota = "exhausted";
    const res = await post(`/v1/quarry/jobs/${J}/approve`);
    expect(res.statusCode).toBe(402);
    expect(res.json().message).toMatch(/up to 40 credits and you have 3/);
    expect(h.job!.status).toBe("awaiting_approval");
    expect(h.queued).toHaveLength(0);
    expect(rpcs("hold_org_sends")).toHaveLength(0); // a small balance is not a reason to stop the whole account
  });

  it("puts usage on hold when the plan has ended", async () => {
    h.quota = "expired";
    const res = await post(`/v1/quarry/jobs/${J}/approve`);
    expect(res.statusCode).toBe(402);
    expect(res.json().reason).toBe("expired");
    expect(rpcs("hold_org_sends")).toHaveLength(1);
  });

  it("gives the credits back and re-opens the plan if the run cannot be queued", async () => {
    h.queueFails = true;
    const res = await post(`/v1/quarry/jobs/${J}/approve`);
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toMatch(/redis|ECONNREFUSED/i);
    expect(rpcs("settle_quarry_credits")[0]!.args).toEqual({ p_job: J, p_used: 0 });
    expect(h.job!.status).toBe("awaiting_approval");
  });

  it("does not run a kind of search the plan does not allow", async () => {
    h.settings = { enabledUseCases: ["general_research"] };
    expect((await post(`/v1/quarry/jobs/${J}/approve`)).statusCode).toBe(403);
    expect(rpcs("reserve_quarry_credits")).toHaveLength(0);
  });

  it("is for owners and admins only, and only for a plan that is waiting", async () => {
    h.canWrite = false;
    expect((await post(`/v1/quarry/jobs/${J}/approve`)).statusCode).toBe(403);
    h.canWrite = true;
    h.job = jobRow({ status: "running" });
    expect((await post(`/v1/quarry/jobs/${J}/approve`)).statusCode).toBe(409);
    expect(rpcs("reserve_quarry_credits")).toHaveLength(0);
  });
});

describe("cancelling", () => {
  it("asks a running job to stop (it keeps what it found and settles its own credits)", async () => {
    h.job = jobRow({ status: "running", credits_reserved: 40 });
    const res = await post(`/v1/quarry/jobs/${J}/cancel`);
    expect(res.json()).toEqual({ status: "cancelling" });
    expect(adminOps("quarry_jobs", "update")[0]!.payload).toEqual({ cancel_requested: true });
    expect(rpcs("settle_quarry_credits")).toHaveLength(0);
  });

  it("ends a job that has not started, and returns reserved credits in full", async () => {
    h.job = jobRow({ status: "queued", credits_reserved: 40 });
    const res = await post(`/v1/quarry/jobs/${J}/cancel`);
    expect(res.json()).toEqual({ status: "cancelled" });
    expect(h.job!.status).toBe("cancelled");
    expect(rpcs("settle_quarry_credits")[0]!.args).toEqual({ p_job: J, p_used: 0 });
  });

  it("ends a plan nobody approved without touching credits", async () => {
    await post(`/v1/quarry/jobs/${J}/cancel`);
    expect(h.job!.status).toBe("cancelled");
    expect(rpcs("settle_quarry_credits")).toHaveLength(0);
  });

  it("refuses for a finished job or a viewer", async () => {
    h.job = jobRow({ status: "completed" });
    expect((await post(`/v1/quarry/jobs/${J}/cancel`)).statusCode).toBe(409);
    h.job = jobRow();
    h.canWrite = false;
    expect((await post(`/v1/quarry/jobs/${J}/cancel`)).statusCode).toBe(403);
  });
});

describe("refining", () => {
  it("starts a follow-up job from the same brief with the changed instruction", async () => {
    h.job = jobRow({ status: "completed" });
    const res = await post(`/v1/quarry/jobs/${J}/refine`, { instruction: "Only companies with 50+ staff" });
    expect(res.statusCode).toBe(201);
    const ins = adminOps("quarry_jobs", "insert")[0]!.payload as Record<string, unknown>;
    expect(ins).toMatchObject({ brief_id: "b1", parent_job_id: J, status: "understanding" });
    expect(ins.instruction).toBe("find dairy distributors\n\nRefinement: Only companies with 50+ staff");
    expect(h.queued[0]!.queue).toBe("quarry-understand");
  });

  it("only once the search has finished", async () => {
    expect((await post(`/v1/quarry/jobs/${J}/refine`, { instruction: "narrower please" })).statusCode).toBe(409);
  });
});

describe("exporting", () => {
  beforeEach(() => {
    h.leads = [{ id: "L1", fields: { company_name: "=cmd()" }, fit_score: 90, fit_reason: "good", qualified: true }];
    h.sources = [{ lead_id: "L1", field: "company_name", url: "https://acme.test/about", evidence: "e", confidence: 0.9 }];
  });

  it("downloads a CSV with the values and their sources, and records the export", async () => {
    const res = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "csv" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/csv/);
    expect(res.headers["content-disposition"]).toContain(`quarry-${J.slice(0, 8)}.csv`);
    expect(res.body).toContain("Company (source)");
    expect(res.body).toContain("https://acme.test/about");
    expect(res.body).toContain("'=cmd()"); // a formula in scraped text is neutralised
    expect(adminOps("quarry_exports", "insert")[0]!.payload).toMatchObject({ job_id: J, kind: "csv", row_count: 1, created_by: "u1" });
  });

  it("downloads an Excel file", async () => {
    const res = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "xlsx" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/spreadsheetml/);
    expect(res.rawPayload.subarray(0, 2).toString()).toBe("PK"); // an xlsx is a zip
  });

  it("is open to anyone who can see the job, including a viewer, and a 404 for anyone else", async () => {
    h.canWrite = false;
    expect((await post(`/v1/quarry/jobs/${J}/exports`, { kind: "csv" })).statusCode).toBe(200);
    h.job = null;
    expect((await post(`/v1/quarry/jobs/${J}/exports`, { kind: "csv" })).statusCode).toBe(404);
  });

  it("only offers the kinds it can make", async () => {
    expect((await post(`/v1/quarry/jobs/${J}/exports`, { kind: "pdf" })).statusCode).toBe(400);
  });
});

describe("sending results to a web address", () => {
  const url = "https://hooks.example.com/abc?token=secret-token";
  beforeEach(() => {
    h.leads = [{ id: "L1", fields: { company_name: "Acme" }, fit_score: 90, fit_reason: "good", qualified: true }];
    h.sources = [{ lead_id: "L1", field: "company_name", url: "https://acme.test/about", evidence: "e", confidence: 0.9 }];
  });

  it("posts the leads with their sources, and records only the host", async () => {
    const res = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, sent: 1 });
    expect(h.webhookCalls[0]!.method).toBe("POST");
    const sent = JSON.parse(h.webhookCalls[0]!.body);
    expect(sent.leads[0]).toMatchObject({ fit_score: 90, fields: { company_name: "Acme" }, sources: { company_name: [{ url: "https://acme.test/about" }] } });
    const logged = adminOps("quarry_exports", "insert")[0]!.payload as { url: string; kind: string };
    expect(logged).toMatchObject({ kind: "webhook", url: "hooks.example.com" });
    expect(JSON.stringify(logged)).not.toContain("secret-token");
  });

  it("needs write access and the plan's permission", async () => {
    h.canWrite = false;
    expect((await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url })).statusCode).toBe(403);
    h.canWrite = true;
    h.settings = { webhookExportAllowed: false };
    const res = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toMatch(/not switched on/);
    expect(h.webhookCalls).toHaveLength(0);
  });

  it("refuses private or non-https addresses, and says plainly when the address fails", async () => {
    expect((await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url: "not a url" })).statusCode).toBe(400);
    h.webhook = "unsafe";
    const unsafe = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url: "https://10.0.0.5/x" });
    expect(unsafe.statusCode).toBe(400);
    expect(unsafe.json().message).toMatch(/public https address/);
    h.webhook = { ok: false, status: 500 };
    const rejected = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url });
    expect(rejected.statusCode).toBe(502);
    expect(rejected.json().message).toContain("answered 500");
    h.webhook = "down";
    const down = await post(`/v1/quarry/jobs/${J}/exports`, { kind: "webhook", url });
    expect(down.statusCode).toBe(502);
    expect(down.body).not.toMatch(/ECONNREFUSED|10\.0\.0\.9/);
    expect(adminOps("quarry_exports", "insert")).toHaveLength(0);
  });
});
