import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "./test/supabaseMock.js";

vi.mock("./queues.js", () => ({ getQuarryRunQueue: () => ({ add: async () => undefined }) }));
const { runQuarryScheduleTick } = await import("./quarrySchedules.js");

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger;
const NOW = new Date("2026-12-01T10:00:00.000Z");
const PLAN = { use_case: "company_leads", summary: "s", page_budget: 50, target_leads: 20, estimated_credits: 999 };

function schedule(over: Record<string, unknown> = {}) {
  return { id: "s1", project_id: "p1", org_id: "o1", brief_id: "b1", created_by: "u1", plan_snapshot: PLAN, cron: null, interval_hours: 24, timezone: "UTC", active: true, next_run_at: "2026-12-01T09:00:00.000Z", ...over };
}

const state = { due: [] as unknown[], claimWon: true, settings: {} as Record<string, Record<string, unknown>>, quota: "ok", enqueueFails: false, enqueued: [] as string[] };
let db: SupabaseMock;
const deps = () => ({
  db,
  now: () => NOW,
  enqueue: async (id: string) => {
    if (state.enqueueFails) throw new Error("redis down 10.0.0.1");
    state.enqueued.push(id);
  },
});
const ops = (table: string, op?: string) => db.log.filter((o) => o.table === table && (!op || o.op === op));
const rpcs = (name: string) => db.rpcLog.filter((r) => r.name === name);

beforeEach(() => {
  state.due = [schedule()];
  state.claimWon = true;
  state.settings = {};
  state.quota = "ok";
  state.enqueueFails = false;
  state.enqueued = [];
  db = createSupabaseMock({
    rpc: (name) => (name === "reserve_quarry_credits" ? { data: state.quota } : name === "settle_quarry_credits" ? { data: 0 } : undefined),
    query: (op: QueryOp) => {
      if (op.table === "quarry_schedules" && op.op === "select") return { data: state.due };
      if (op.table === "quarry_schedules" && op.op === "update") return { data: state.claimWon ? [{ id: "s1" }] : [] };
      if (op.table === "quarry_jobs" && op.op === "insert") return { data: { id: "job-1" } };
      if (op.table === "quarry_plans" && op.op === "insert") return { data: { id: "plan-1" } };
      if (op.table === "quarry_settings") return { data: state.settings[String(op.filters.find((f) => f[1] === "scope")?.[2])] ? { settings: state.settings[String(op.filters.find((f) => f[1] === "scope")?.[2])] } : null };
      return undefined;
    },
  });
});

describe("starting scheduled searches", () => {
  it("claims a due schedule, creates the job and plan, reserves credits and queues the run", async () => {
    expect(await runQuarryScheduleTick(log, deps())).toBe(1);
    const claim = ops("quarry_schedules", "update")[0]!;
    expect(claim.payload).toMatchObject({ last_run_at: NOW.toISOString(), next_run_at: "2026-12-02T10:00:00.000Z" });
    expect(claim.filters).toEqual(expect.arrayContaining([["eq", "id", "s1"], ["eq", "next_run_at", "2026-12-01T09:00:00.000Z"]]));
    const job = ops("quarry_jobs", "insert")[0]!.payload as Record<string, unknown>;
    expect(job).toMatchObject({ brief_id: "b1", project_id: "p1", created_by: "u1", status: "queued", schedule_id: "s1", use_case: "company_leads", budgets: { pageBudget: 50, targetLeads: 20 } });
    expect((job.settings_snapshot as Record<string, number>).maxPagesPerJob).toBe(50);
    const plan = ops("quarry_plans", "insert")[0]!.payload as Record<string, unknown>;
    expect(plan).toMatchObject({ job_id: "job-1", version: 1, estimated_credits: 20, approved_by: "u1" });
    expect(rpcs("reserve_quarry_credits")[0]!.args).toEqual({ p_org: "o1", p_job: "job-1", p_amount: 20 });
    expect(state.enqueued).toEqual(["job-1"]);
  });

  it("does nothing when another worker already claimed it", async () => {
    state.claimWon = false;
    expect(await runQuarryScheduleTick(log, deps())).toBe(0);
    expect(ops("quarry_jobs", "insert")).toHaveLength(0);
    expect(state.enqueued).toHaveLength(0);
  });

  it("only looks at active schedules that are due", async () => {
    await runQuarryScheduleTick(log, deps());
    const q = ops("quarry_schedules", "select")[0]!;
    expect(q.filters).toEqual(expect.arrayContaining([["eq", "active", true], ["lte", "next_run_at", NOW.toISOString()]]));
  });

  it("records a failed run in plain words when there are not enough credits, and queues nothing", async () => {
    state.quota = "exhausted";
    expect(await runQuarryScheduleTick(log, deps())).toBe(1);
    const failure = ops("quarry_jobs", "update").find((o) => (o.payload as { status?: string }).status === "failed")!;
    expect((failure.payload as { error_message: string }).error_message).toMatch(/not enough credits/);
    expect(state.enqueued).toHaveLength(0);
  });

  it("explains a plan that ended or is on hold", async () => {
    for (const [quota, text] of [["expired", /plan had ended/], ["held", /on hold/]] as const) {
      state.quota = quota;
      db.log.length = 0;
      await runQuarryScheduleTick(log, deps());
      const failure = ops("quarry_jobs", "update").find((o) => (o.payload as { status?: string }).status === "failed")!;
      expect((failure.payload as { error_message: string }).error_message).toMatch(text);
    }
  });

  it("does not run when the plan no longer allows scheduled searches", async () => {
    state.settings = { platform: { schedulingAllowed: false } };
    await runQuarryScheduleTick(log, deps());
    expect(rpcs("reserve_quarry_credits")).toHaveLength(0);
    expect(state.enqueued).toHaveLength(0);
    const failure = ops("quarry_jobs", "update").find((o) => (o.payload as { status?: string }).status === "failed")!;
    expect((failure.payload as { error_message: string }).error_message).toMatch(/no longer switched on/);
  });

  it("gives the credits back if the run cannot be queued", async () => {
    state.enqueueFails = true;
    await runQuarryScheduleTick(log, deps());
    expect(rpcs("settle_quarry_credits")[0]!.args).toEqual({ p_job: "job-1", p_used: 0 });
    const failure = ops("quarry_jobs", "update").find((o) => (o.payload as { status?: string }).status === "failed")!;
    expect(JSON.stringify(failure.payload)).not.toMatch(/redis|10\.0\.0\.1/i);
  });

  it("pauses a schedule whose timing no longer works instead of retrying it forever", async () => {
    state.due = [schedule({ cron: "garbage", interval_hours: null })];
    await runQuarryScheduleTick(log, deps());
    expect(ops("quarry_schedules", "update")[0]!.payload).toMatchObject({ active: false });
  });

  it("one schedule failing does not stop the next", async () => {
    state.due = [schedule({ id: "bad", plan_snapshot: null }), schedule({ id: "s1" })];
    expect(await runQuarryScheduleTick(log, deps())).toBe(1);
    expect(state.enqueued).toEqual(["job-1"]);
  });
});
