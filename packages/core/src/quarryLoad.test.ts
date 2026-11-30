import { describe, expect, it } from "vitest";
import { loadQuarrySettings } from "./quarryLoad.js";

describe("loading settings", () => {
  it("reads each level for this organization and project and resolves them", async () => {
    const rows: Record<string, unknown> = { "platform:": { maxPagesPerJob: 300 }, "plan:p1": { maxPagesPerJob: 100 }, "org:o1": { maxPagesPerJob: 60 }, "project:pr1": { maxLeadsPerJob: 20 } };
    const db = {
      from(table: string) {
        const f: Record<string, unknown> = {};
        const q: any = {
          select: () => q,
          eq: (c: string, v: unknown) => ((f[c] = v), q),
          is: (c: string) => ((f[c] = null), q),
          maybeSingle: async () => {
            if (table === "org_billing") return { data: { plan_id: "p1" } };
            const key = `${f.scope}:${f.scope_id ?? ""}`;
            return { data: rows[key] ? { settings: rows[key] } : null };
          },
        };
        return q;
      },
    };
    const s = await loadQuarrySettings(db, "o1", "pr1", { maxPagesPerJob: 40 });
    expect(s.maxPagesPerJob).toBe(40);
    expect(s.maxLeadsPerJob).toBe(20);
  });
});
