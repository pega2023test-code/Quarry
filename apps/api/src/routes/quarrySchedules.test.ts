import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "../test/supabaseMock.js";
import { resetActorLimitsForTests } from "../userRateLimit.js";

const P = "11111111-1111-4111-8111-111111111111";
const J = "22222222-2222-4222-8222-222222222222";
const S = "33333333-3333-4333-8333-333333333333";

const h = vi.hoisted(() => ({
  admin: null as unknown as SupabaseMock,
  user: null as unknown as SupabaseMock,
  canWrite: true,
  project: { id: "11111111-1111-4111-8111-111111111111", org_id: "o1" } as Record<string, unknown> | null,
  job: null as Record<string, unknown> | null,
  schedule: null as Record<string, unknown> | null,
  active: 0,
  settings: {} as Record<string, unknown>,
  rlsDenied: false,
}));
vi.mock("@app/db", async (orig) => ({ ...(await orig<typeof import("@app/db")>()), createAdminClient: () => h.admin, createAnonClient: () => h.user }));
vi.mock("../quarry/settings.js", async () => {
  const core = await import("@app/core");
  return { loadQuarrySettings: async () => core.resolveQuarrySettings([{ scope: "platform", settings: h.settings }]) };
});
vi.mock("../platformEmail.js", () => ({ sendPlatformEmail: async () => undefined }));
const { buildApp } = await import("../app.js");

const headers = { authorization: "Bearer tok" };
const post = (url: string, payload: unknown) => app.inject({ method: "POST", url: `/v1${url}`, headers, payload: payload as object });
const patch = (url: string, payload: unknown) => app.inject({ method: "PATCH", url: `/v1${url}`, headers, payload: payload as object });
const del = (url: string) => app.inject({ method: "DELETE", url: `/v1${url}`, headers });
const userOps = (table: string, op?: string) => h.admin.log.filter((o) => o.table === table && (!op || o.op === op)); // schedules are written with the service role after the checks

let app: FastifyInstance;
beforeEach(async () => {
  resetActorLimitsForTests();
  h.canWrite = true;
  h.project = { id: P, org_id: "o1" };
  h.job = { id: J, project_id: P, org_id: "o1", brief_id: "b1", status: "completed", current_plan_id: "pl1" };
  h.schedule = { id: S, project_id: P, org_id: "o1", cron: "0 9 * * 1", interval_hours: null, timezone: "Asia/Kolkata", active: true };
  h.active = 0;
  h.settings = {};
  h.rlsDenied = false;
  h.admin = createSupabaseMock({
    users: { tok: { id: "u1", email: "u@x.com" } },
    query: (op: QueryOp) => {
      if (op.table !== "quarry_schedules") return undefined;
      if (h.rlsDenied) return { error: { code: "42501", message: "row-level security" } };
      return { data: { id: S, ...(op.payload as object) } };
    },
  });
  h.user = createSupabaseMock({
    rpc: (name) => (name === "can_write_project" ? { data: h.canWrite } : undefined),
    query: (op: QueryOp) => {
      if (op.table === "projects") return { data: h.project };
      if (op.table === "quarry_jobs") return { data: h.job };
      if (op.table === "quarry_plans") return { data: { plan: { summary: "plan" } } };
      if (op.table === "quarry_schedules") {
        if (op.op === "select" && op.filters.some((f) => f[1] === "active")) return { data: null, count: h.active };
        if (op.op === "select") return { data: op.single ? h.schedule : [h.schedule] };
        if (h.rlsDenied) return { error: { code: "42501", message: "row-level security" } };
        return { data: { id: S, ...(op.payload as object) } };
      }
      return undefined;
    },
  });
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
});

describe("creating a schedule", () => {
  it("copies the approved plan and works out the first run", async () => {
    const res = await post(`/projects/${P}/quarry/schedules`, { jobId: J, cron: "0 9 * * 1", timezone: "Asia/Kolkata" });
    expect(res.statusCode).toBe(201);
    const ins = userOps("quarry_schedules", "insert")[0]!.payload as Record<string, unknown>;
    expect(ins).toMatchObject({ project_id: P, brief_id: "b1", created_by: "u1", cron: "0 9 * * 1", interval_hours: null, active: true, plan_snapshot: { summary: "plan" } });
    expect(new Date(String(ins.next_run_at)).getTime()).toBeGreaterThan(Date.now());
  });

  it("takes hours between runs instead of a pattern", async () => {
    const res = await post(`/projects/${P}/quarry/schedules`, { jobId: J, intervalHours: 24 });
    expect(res.statusCode).toBe(201);
    expect(userOps("quarry_schedules", "insert")[0]!.payload).toMatchObject({ cron: null, interval_hours: 24 });
  });

  it("refuses timing that is invalid, too frequent or ambiguous, in plain words", async () => {
    const frequent = await post(`/projects/${P}/quarry/schedules`, { jobId: J, cron: "*/5 * * * *" });
    expect(frequent.statusCode).toBe(400);
    expect(frequent.json().message).toBe("Searches can repeat at most once an hour.");
    expect((await post(`/projects/${P}/quarry/schedules`, { jobId: J })).statusCode).toBe(400);
    expect((await post(`/projects/${P}/quarry/schedules`, { jobId: J, cron: "0 9 * * 1", intervalHours: 5 })).statusCode).toBe(400);
    expect(userOps("quarry_schedules", "insert")).toHaveLength(0);
  });

  it("needs write access, a finished search and the plan's permission", async () => {
    h.canWrite = false;
    expect((await post(`/projects/${P}/quarry/schedules`, { jobId: J, intervalHours: 24 })).statusCode).toBe(403);
    h.canWrite = true;
    h.job = { ...h.job!, status: "running" };
    expect((await post(`/projects/${P}/quarry/schedules`, { jobId: J, intervalHours: 24 })).statusCode).toBe(400);
    h.job = { ...h.job!, status: "completed" };
    h.settings = { schedulingAllowed: false };
    const res = await post(`/projects/${P}/quarry/schedules`, { jobId: J, intervalHours: 24 });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toMatch(/not switched on/);
    h.job = null;
    h.settings = {};
    expect((await post(`/projects/${P}/quarry/schedules`, { jobId: J, intervalHours: 24 })).statusCode).toBe(404);
  });

  it("caps the number of active schedules in a project", async () => {
    h.active = 10;
    const res = await post(`/projects/${P}/quarry/schedules`, { jobId: J, intervalHours: 24 });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/up to 10/);
  });
});

describe("changing and removing a schedule", () => {
  it("pauses and resumes, recomputing the next run on resume", async () => {
    expect((await patch(`/quarry/schedules/${S}`, { active: false })).statusCode).toBe(200);
    expect(userOps("quarry_schedules", "update")[0]!.payload).toEqual({ active: false });
    await patch(`/quarry/schedules/${S}`, { active: true });
    const resume = userOps("quarry_schedules", "update")[1]!.payload as Record<string, unknown>;
    expect(resume.active).toBe(true);
    expect(new Date(String(resume.next_run_at)).getTime()).toBeGreaterThan(Date.now());
  });

  it("switching from a pattern to hours clears the pattern, and a bad timing is refused", async () => {
    await patch(`/quarry/schedules/${S}`, { intervalHours: 12 });
    expect(userOps("quarry_schedules", "update")[0]!.payload).toMatchObject({ cron: null, interval_hours: 12 });
    expect((await patch(`/quarry/schedules/${S}`, { cron: "* * * * *" })).statusCode).toBe(400);
  });

  it("will not resume when the plan no longer allows schedules", async () => {
    h.settings = { schedulingAllowed: false };
    expect((await patch(`/quarry/schedules/${S}`, { active: true })).statusCode).toBe(403);
  });

  it("deletes, but only with write access, and a 404 for one that is not theirs", async () => {
    h.canWrite = false;
    expect((await del(`/quarry/schedules/${S}`)).statusCode).toBe(403);
    h.canWrite = true;
    expect((await del(`/quarry/schedules/${S}`)).statusCode).toBe(200);
    h.schedule = null;
    expect((await del(`/quarry/schedules/${S}`)).statusCode).toBe(404);
    expect((await patch(`/quarry/schedules/${S}`, { active: false })).statusCode).toBe(404);
  });

  it("never leaks a database error", async () => {
    h.rlsDenied = true;
    const res = await patch(`/quarry/schedules/${S}`, { active: false });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toMatch(/row-level/);
  });
});

describe("listing", () => {
  it("lists a project's schedules with their search text", async () => {
    const res = await app.inject({ method: "GET", url: `/v1/projects/${P}/quarry/schedules`, headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().schedules).toHaveLength(1);
    expect(h.user.log.find((o) => o.table === "quarry_schedules")!.filters).toContainEqual(["eq", "project_id", P]);
  });
});
