import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "./test/supabaseMock.js";
import { CURSOR_KEY, jobAlert, runQuarryAlertTick } from "./quarryAlerts.js";

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger;
const job = (over: Record<string, unknown> = {}) => ({ id: "j1", project_id: "p1", created_by: "u1", status: "completed", leads_qualified: 4, leads_found: 9, finished_at: "2026-12-01T10:05:00Z", schedule_id: null, ...over });

const state = { cursor: "2026-12-01T10:00:00Z" as string | null, jobs: [] as unknown[], subs: [] as unknown[], prefs: [] as unknown[], subsError: false, sent: [] as { id: string; title: string; body: string; url?: string }[], sendResult: { ok: true } as { ok: boolean; gone?: boolean; status?: number; message?: string } };
let db: SupabaseMock;
const send = async (sub: { id: string }, payload: { title: string; body: string; url?: string }) => {
  state.sent.push({ id: sub.id, ...payload });
  return state.sendResult as never;
};
const ops = (table: string, op?: string) => db.log.filter((o) => o.table === table && (!op || o.op === op));

beforeEach(() => {
  state.cursor = "2026-12-01T10:00:00Z";
  state.jobs = [job()];
  state.subs = [{ id: "d1", user_id: "u1", endpoint: "e", p256dh: "p", auth: "a" }];
  state.prefs = [];
  state.subsError = false;
  state.sent = [];
  state.sendResult = { ok: true };
  db = createSupabaseMock({
    query: (op: QueryOp) => {
      if (op.table === "push_state" && op.op === "select") return { data: state.cursor ? { value: state.cursor } : null };
      if (op.table === "quarry_jobs") return { data: state.jobs };
      if (op.table === "push_subscriptions" && op.op === "select") return state.subsError ? { error: { message: "down" } } : { data: state.subs };
      if (op.table === "push_preferences") return { data: state.prefs };
      return undefined;
    },
  });
});

describe("what the alert says", () => {
  it("is short, specific and opens the search", () => {
    expect(jobAlert({ id: "j1", status: "completed", leads_qualified: 4, schedule_id: null }, false)).toMatchObject({ title: "Your search is ready", body: "4 leads fit your profile.", url: "/quarry/j1", tag: "quarry-job-j1" });
    expect(jobAlert({ id: "j1", status: "completed", leads_qualified: 1, schedule_id: "s" }, false)).toMatchObject({ title: "Your scheduled search has run", body: "1 lead fits your profile." });
    expect(jobAlert({ id: "j1", status: "completed", leads_qualified: 0, schedule_id: null }, false).body).toBe("No new leads fit your profile this time.");
    expect(jobAlert({ id: "j1", status: "failed", leads_qualified: 0, schedule_id: null }, false).title).toBe("Your search stopped");
  });
  it("says nothing about the content when the person hides details", () => {
    const a = jobAlert({ id: "j1", status: "completed", leads_qualified: 4, schedule_id: null }, true);
    expect(a.body).toBe("Tap to open it.");
    expect(JSON.stringify(a)).not.toMatch(/\b4\b/);
  });
});

describe("telling the person", () => {
  it("alerts the person who started a finished search, and moves the cursor", async () => {
    expect(await runQuarryAlertTick(log, db, send as never, true)).toBe(1);
    expect(state.sent).toEqual([{ id: "d1", title: "Your search is ready", body: "4 leads fit your profile.", url: "/quarry/j1", tag: "quarry-job-j1" }]);
    expect(ops("push_state", "upsert")[0]!.payload).toMatchObject({ key: CURSOR_KEY, value: "2026-12-01T10:05:00Z" });
  });

  it("looks only at searches that ended after the cursor and not at cancelled ones", async () => {
    await runQuarryAlertTick(log, db, send as never, true);
    const q = ops("quarry_jobs")[0]!;
    expect(q.filters).toEqual(expect.arrayContaining([["in", "status", ["completed", "partial", "failed"]], ["gt", "finished_at", "2026-12-01T10:00:00Z"]]));
  });

  it("only goes to the device of the person who started it", async () => {
    state.subs = [{ id: "d1", user_id: "u1", endpoint: "e", p256dh: "p", auth: "a" }, { id: "d2", user_id: "someone-else", endpoint: "e", p256dh: "p", auth: "a" }];
    await runQuarryAlertTick(log, db, send as never, true);
    expect(state.sent.map((s) => s.id)).toEqual(["d1"]);
  });

  it("respects each person's choices: updates off, a muted project, hidden details", async () => {
    state.prefs = [{ user_id: "u1", updates: false, attention: true, hide_details: false, muted_project_ids: [] }];
    expect(await runQuarryAlertTick(log, db, send as never, true)).toBe(0);
    state.prefs = [{ user_id: "u1", updates: true, attention: true, hide_details: false, muted_project_ids: ["p1"] }];
    expect(await runQuarryAlertTick(log, db, send as never, true)).toBe(0);
    state.prefs = [{ user_id: "u1", updates: true, attention: true, hide_details: true, muted_project_ids: [] }];
    await runQuarryAlertTick(log, db, send as never, true);
    expect(state.sent[0]!.body).toBe("Tap to open it.");
  });

  it("removes a device the push service says is gone, and keeps going on other failures", async () => {
    state.sendResult = { ok: false, gone: true, status: 410, message: "gone" };
    await runQuarryAlertTick(log, db, send as never, true);
    expect(ops("push_subscriptions", "delete")).toHaveLength(1);
    state.sendResult = { ok: false, gone: false, status: 500, message: "boom" };
    await expect(runQuarryAlertTick(log, db, send as never, true)).resolves.toBe(0);
  });

  it("does not flood on the first look: it only remembers 'now'", async () => {
    state.cursor = null;
    expect(await runQuarryAlertTick(log, db, send as never, true)).toBe(0);
    expect(state.sent).toHaveLength(0);
    expect(ops("push_state", "upsert")[0]!.payload).toMatchObject({ key: CURSOR_KEY });
  });

  it("keeps the cursor where it was when it cannot read the devices, so no alert is lost", async () => {
    state.subsError = true;
    await expect(runQuarryAlertTick(log, db, send as never, true)).rejects.toBeTruthy();
    expect(ops("push_state", "upsert")).toHaveLength(0);
  });

  it("does nothing when phone alerts are not set up", async () => {
    expect(await runQuarryAlertTick(log, db, send as never, false)).toBe(0);
    expect(db.log).toHaveLength(0);
  });

  it("skips a search that has no person to tell (a schedule whose creator was removed)", async () => {
    state.jobs = [job({ created_by: null })];
    expect(await runQuarryAlertTick(log, db, send as never, true)).toBe(0);
  });
});
