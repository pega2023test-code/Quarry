import { describe, expect, it } from "vitest";
import { checkScheduleTiming, nextRunAt } from "./quarrySchedule.js";

const at = (iso: string) => new Date(iso);

describe("next run", () => {
  it("adds the hours for an interval", () => {
    expect(nextRunAt({ cron: null, interval_hours: 24, timezone: "Asia/Kolkata" }, at("2026-12-01T00:00:00Z"))?.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    expect(nextRunAt({ cron: null, interval_hours: 0, timezone: "UTC" }, new Date())).toBeNull();
    expect(nextRunAt({ cron: null, interval_hours: 1.5, timezone: "UTC" }, new Date())).toBeNull();
  });

  it("follows a cron pattern in the person's own time zone", () => {
    // Every Monday at 9am India time = 03:30 UTC. 2026-12-01 is a Tuesday: the next Monday is 7 December.
    expect(nextRunAt({ cron: "0 9 * * 1", interval_hours: null, timezone: "Asia/Kolkata" }, at("2026-12-01T00:00:00Z"))?.toISOString()).toBe("2026-12-07T03:30:00.000Z");
  });

  it("is null for nonsense, or both or neither being set", () => {
    expect(nextRunAt({ cron: "not a cron", interval_hours: null, timezone: "UTC" }, new Date())).toBeNull();
    expect(nextRunAt({ cron: "0 9 * * *", interval_hours: null, timezone: "Mars/Base" }, new Date())).toBeNull();
    expect(nextRunAt({ cron: "0 9 * * *", interval_hours: 5, timezone: "UTC" }, new Date())).toBeNull();
    expect(nextRunAt({ cron: null, interval_hours: null, timezone: "UTC" }, new Date())).toBeNull();
  });
});

describe("what timing is allowed", () => {
  const now = at("2026-12-01T00:00:00Z");
  it("accepts sensible schedules", () => {
    expect(checkScheduleTiming({ cron: "0 9 * * 1", interval_hours: null, timezone: "Asia/Kolkata" }, now)).toBeNull();
    expect(checkScheduleTiming({ cron: null, interval_hours: 12, timezone: "UTC" }, now)).toBeNull();
    expect(checkScheduleTiming({ cron: "0 */2 * * *", interval_hours: null, timezone: "UTC" }, now)).toBeNull();
  });
  it("refuses more often than hourly, and invalid or ambiguous timing, in plain words", () => {
    expect(checkScheduleTiming({ cron: "*/5 * * * *", interval_hours: null, timezone: "UTC" }, now)).toBe("Searches can repeat at most once an hour.");
    expect(checkScheduleTiming({ cron: "0,10 * * * *", interval_hours: null, timezone: "UTC" }, now)).toBe("Searches can repeat at most once an hour.");
    expect(checkScheduleTiming({ cron: "0 9 * *", interval_hours: null, timezone: "UTC" }, now)).toMatch(/five parts/);
    expect(checkScheduleTiming({ cron: "99 9 * * *", interval_hours: null, timezone: "UTC" }, now)).toMatch(/not valid/);
    expect(checkScheduleTiming({ cron: null, interval_hours: 0, timezone: "UTC" }, now)).toMatch(/whole number/);
    expect(checkScheduleTiming({ cron: "0 9 * * *", interval_hours: 4, timezone: "UTC" }, now)).toMatch(/not both/);
    expect(checkScheduleTiming({ cron: null, interval_hours: null, timezone: "UTC" }, now)).toMatch(/not both/);
  });
});
