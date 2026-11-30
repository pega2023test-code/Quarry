import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "./test/supabaseMock.js";
import { billableCredits, runQuarryStaleTick } from "./quarryStale.js";

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger;
const NOW = new Date("2026-12-01T12:00:00Z");
const job = (over: Record<string, unknown> = {}) => ({ id: "j1", status: "running", credits_reserved: 40, pages_fetched: 12, leads_qualified: 6, settings_snapshot: { creditsPerQualifiedLead: 2, minCreditsPerJob: 5 }, ...over });

const state = { running: [] as unknown[], queued: [] as unknown[], wins: true };
let db: SupabaseMock;
const ops = (op?: string) => db.log.filter((o) => o.table === "quarry_jobs" && (!op || o.op === op));
const rpcs = () => db.rpcLog.filter((r) => r.name === "settle_quarry_credits");

beforeEach(() => {
  state.running = [];
  state.queued = [];
  state.wins = true;
  db = createSupabaseMock({
    rpc: (name) => (name === "settle_quarry_credits" ? { data: 0 } : undefined),
    query: (op: QueryOp) => {
      if (op.table !== "quarry_jobs") return undefined;
      if (op.op === "select") return { data: op.filters.some((f) => f[1] === "status" && f[2] === "running") ? state.running : state.queued };
      return { data: state.wins ? [{ id: "j1" }] : [] };
    },
  });
});

describe("what a stalled search is billed", () => {
  it("bills qualified leads at its own rate, with the minimum once it did work, and nothing before", () => {
    expect(billableCredits(job() as never)).toBe(12);
    expect(billableCredits(job({ leads_qualified: 1 }) as never)).toBe(5);
    expect(billableCredits(job({ leads_qualified: 0, pages_fetched: 0 }) as never)).toBe(0);
    expect(billableCredits(job({ settings_snapshot: null, leads_qualified: 3 }) as never)).toBe(5);
  });
});

describe("ending searches whose engine is gone", () => {
  it("fails a silent running search, keeps its results and settles what it earned", async () => {
    state.running = [job()];
    expect(await runQuarryStaleTick(log, db, NOW)).toBe(1);
    const update = ops("update")[0]!;
    expect(update.payload).toMatchObject({ status: "failed", stop_reason: "error" });
    expect((update.payload as { error_message: string }).error_message).toMatch(/stopped unexpectedly/);
    expect(update.filters).toEqual(expect.arrayContaining([["eq", "status", "running"], ["lt", "updated_at", new Date(NOW.getTime() - 20 * 60_000).toISOString()]]));
    expect(rpcs()[0]!.args).toEqual({ p_job: "j1", p_used: 12 });
    expect(ops("delete")).toHaveLength(0); // nothing it found is deleted
  });

  it("returns every credit of an approved search that never started", async () => {
    state.queued = [job({ status: "queued", pages_fetched: 0, leads_qualified: 0 })];
    expect(await runQuarryStaleTick(log, db, NOW)).toBe(1);
    expect(rpcs()[0]!.args).toEqual({ p_job: "j1", p_used: 0 });
    expect(ops("update")[0]!.filters).toContainEqual(["lt", "updated_at", new Date(NOW.getTime() - 60 * 60_000).toISOString()]);
  });

  it("leaves a search alone when it woke up in the meantime (the conditional update matched nothing)", async () => {
    state.running = [job()];
    state.wins = false;
    expect(await runQuarryStaleTick(log, db, NOW)).toBe(0);
    expect(rpcs()).toHaveLength(0);
  });

  it("does not settle a search that reserved nothing", async () => {
    state.running = [job({ credits_reserved: 0 })];
    await runQuarryStaleTick(log, db, NOW);
    expect(rpcs()).toHaveLength(0);
  });

  it("reads errors without throwing", async () => {
    db = createSupabaseMock({ query: (op) => (op.table === "quarry_jobs" ? { error: { message: "down" } } : undefined) });
    expect(await runQuarryStaleTick(log, db, NOW)).toBe(0);
  });
});
