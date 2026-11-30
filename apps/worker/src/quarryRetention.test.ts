import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "./test/supabaseMock.js";
import { isExpired, retentionDaysFor, runQuarryRetentionTick } from "./quarryRetention.js";

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger;
const NOW = new Date("2026-12-01T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const job = (id: string, finishedDaysAgo: number, retentionDays?: unknown) => ({ id, finished_at: daysAgo(finishedDaysAgo), settings_snapshot: retentionDays === undefined ? null : { retentionDays } });

let jobs: unknown[] = [];
let failDelete = false;
let db: SupabaseMock;
const ops = (table: string, op?: string) => db.log.filter((o) => o.table === table && (!op || o.op === op));

beforeEach(() => {
  jobs = [];
  failDelete = false;
  db = createSupabaseMock({
    query: (op: QueryOp) => {
      if (op.table === "quarry_jobs" && op.op === "select") return { data: jobs };
      if (op.op === "delete" && failDelete && op.table === "quarry_job_events") return { error: { message: "db down 10.0.0.1" } };
      return undefined;
    },
  });
});

describe("how long results are kept", () => {
  it("uses the period frozen in the search's settings, else the platform default of 90 days", () => {
    expect(retentionDaysFor({ settings_snapshot: { retentionDays: 30 } })).toBe(30);
    expect(retentionDaysFor({ settings_snapshot: null })).toBe(90);
    expect(retentionDaysFor({ settings_snapshot: { retentionDays: "soon" } })).toBe(90);
    expect(retentionDaysFor({ settings_snapshot: { retentionDays: -1 } })).toBe(90);
    expect(retentionDaysFor({ settings_snapshot: { retentionDays: 0 } })).toBe(0);
  });
  it("is expired exactly when the period has passed", () => {
    expect(isExpired(job("a", 31, 30) as never, NOW)).toBe(true);
    expect(isExpired(job("a", 30, 30) as never, NOW)).toBe(true);
    expect(isExpired(job("a", 29, 30) as never, NOW)).toBe(false);
    expect(isExpired(job("a", 89) as never, NOW)).toBe(false);
    expect(isExpired(job("a", 91) as never, NOW)).toBe(true);
  });
});

describe("deleting expired results", () => {
  it("deletes the leads and the log of expired searches only, and stamps them", async () => {
    jobs = [job("old", 40, 30), job("fresh", 5, 30), job("default-old", 120)];
    expect(await runQuarryRetentionTick(log, db, NOW)).toBe(2);
    const deletedLeads = ops("quarry_leads", "delete").map((o) => o.filters.find((f) => f[1] === "job_id")![2]);
    expect(deletedLeads).toEqual(["old", "default-old"]);
    expect(ops("quarry_job_events", "delete")).toHaveLength(2);
    const stamps = ops("quarry_jobs", "update");
    expect(stamps.map((o) => o.filters.find((f) => f[1] === "id")![2])).toEqual(["old", "default-old"]);
    expect(stamps[0]!.payload).toEqual({ purged_at: NOW.toISOString(), result: null });
  });

  it("never touches the cost ledger, exports or the project's seen-lead memory", async () => {
    jobs = [job("old", 400)];
    await runQuarryRetentionTick(log, db, NOW);
    for (const table of ["quarry_cost_ledger", "quarry_exports", "quarry_seen_leads", "quarry_credit_charges"]) expect(ops(table)).toHaveLength(0);
  });

  it("only visits finished searches that have not been purged", async () => {
    await runQuarryRetentionTick(log, db, NOW);
    const q = ops("quarry_jobs", "select")[0]!;
    expect(q.filters).toEqual(expect.arrayContaining([["not", "finished_at", "is"], ["is", "purged_at", null]]));
  });

  it("does not stamp a search whose deletion failed, so it is tried again", async () => {
    jobs = [job("old", 400)];
    failDelete = true;
    expect(await runQuarryRetentionTick(log, db, NOW)).toBe(0);
    expect(ops("quarry_jobs", "update")).toHaveLength(0);
  });

  it("carries on with the next search after one fails", async () => {
    jobs = [job("a", 400), job("b", 400)];
    let calls = 0;
    db = createSupabaseMock({
      query: (op: QueryOp) => {
        if (op.table === "quarry_jobs" && op.op === "select") return { data: jobs };
        if (op.op === "delete" && op.table === "quarry_job_events" && ++calls === 1) return { error: { message: "boom" } };
        return undefined;
      },
    });
    expect(await runQuarryRetentionTick(log, db, NOW)).toBe(1);
  });

  it("is not blocked by a long run of searches that are old but still inside their retention", async () => {
    const keep = Array.from({ length: 50 }, (_, i) => job(`keep-${i}`, 100 - i * 0.01, 3650)); // 50 oldest, kept for ten years
    const expired = [job("expired", 10, 1)];
    db = createSupabaseMock({
      query: (op: QueryOp) => {
        if (op.table === "quarry_jobs" && op.op === "select") {
          const after = op.filters.find((f) => f[0] === "gt" && f[1] === "finished_at")?.[2] as string | undefined;
          return { data: after ? expired : keep };
        }
        return undefined;
      },
    });
    expect(await runQuarryRetentionTick(log, db, NOW)).toBe(1);
    expect(ops("quarry_leads", "delete")[0]!.filters.find((f) => f[1] === "job_id")![2]).toBe("expired");
  });

  it("reports a read failure without throwing", async () => {
    db = createSupabaseMock({ query: (op) => (op.table === "quarry_jobs" ? { error: { message: "down" } } : undefined) });
    expect(await runQuarryRetentionTick(log, db, NOW)).toBe(0);
  });
});
