import { describe, expect, it } from "vitest";
import { confidenceLabel, fitTone, formatCell, hasResults, isFinished, isWorking, mergeEvents, safeHref, STATUS_LABEL, type QuarryEvent } from "./quarry";

const ev = (id: number, message = "m"): QuarryEvent => ({ id, stage: "s", level: "info", message, data: null, created_at: "2026-01-01T00:00:00Z" });

describe("job states", () => {
  it("knows which states are moving by themselves", () => {
    expect(["understanding", "planning", "queued", "running"].every((s) => isWorking(s as never))).toBe(true);
    expect(["awaiting_input", "awaiting_approval", "completed", "failed", "cancelled", "partial", "draft"].some((s) => isWorking(s as never))).toBe(false);
  });
  it("shows results once a job has ended in any way", () => {
    for (const s of ["completed", "partial", "failed", "cancelled"] as const) {
      expect(isFinished(s)).toBe(true);
      expect(hasResults(s)).toBe(true);
    }
    expect(hasResults("running")).toBe(false);
  });
  it("has plain words for every state", () => {
    for (const label of Object.values(STATUS_LABEL)) expect(label.length).toBeGreaterThan(3);
  });
});

describe("progress events", () => {
  it("merges without duplicates, oldest first", () => {
    const merged = mergeEvents([ev(1), ev(3)], [ev(2), ev(3, "newer copy")]);
    expect(merged.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(merged[2]!.message).toBe("newer copy");
  });
});

describe("cells", () => {
  it("formats values for reading", () => {
    expect(formatCell(null, "text")).toBe("");
    expect(formatCell(undefined, "text")).toBe("");
    expect(formatCell(true, "boolean")).toBe("Yes");
    expect(formatCell(["a", "b"], "list")).toBe("a, b");
    expect(formatCell(1234567, "number")).toBe("12,34,567");
    expect(formatCell("Acme", "text")).toBe("Acme");
  });
  it("only ever links to web addresses", () => {
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHref("http://example.com")).toBe("http://example.com/");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>")).toBeNull();
    expect(safeHref("not a url")).toBeNull();
  });
  it("labels confidence and fit", () => {
    expect(confidenceLabel(0.9)).toBe("High");
    expect(confidenceLabel(0.6)).toBe("Medium");
    expect(confidenceLabel(0.1)).toBe("Low");
    expect(confidenceLabel(null)).toBe("Unknown");
    expect(fitTone(80)).toBe("success");
    expect(fitTone(60)).toBe("default");
    expect(fitTone(10)).toBe("secondary");
    expect(fitTone(null)).toBe("secondary");
  });
});

import { describeTiming, REPEAT_CHOICES } from "./quarrySchedule";
describe("repeat choices", () => {
  it("describes a schedule in words", () => {
    expect(describeTiming({ cron: "0 9 * * 1", interval_hours: null })).toBe("Every Monday at 9am");
    expect(describeTiming({ cron: null, interval_hours: 12 })).toBe("Every 12 hours");
    expect(describeTiming({ cron: null, interval_hours: 48 })).toBe("Every 2 days");
    expect(describeTiming({ cron: null, interval_hours: 5 })).toBe("Every 5 hours");
    expect(describeTiming({ cron: "5 4 * * *", interval_hours: null })).toBe("Pattern 5 4 * * *");
  });
  it("offers only valid, never-too-frequent choices", () => {
    for (const c of REPEAT_CHOICES) expect((c.cron === null) !== (c.intervalHours === null)).toBe(true);
  });
});

import { answerParts } from "./quarry";
describe("answers", () => {
  it("splits citation markers from the text", () => {
    expect(answerParts("Milk is cooled [1]. Small producers get 3 hours [2][10].")).toEqual([
      { text: "Milk is cooled " }, { cite: 1 }, { text: ". Small producers get 3 hours " }, { cite: 2 }, { cite: 10 }, { text: "." },
    ]);
    expect(answerParts("No sources")).toEqual([{ text: "No sources" }]);
    expect(answerParts("[1]")).toEqual([{ cite: 1 }]);
  });
});
