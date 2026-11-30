import cronParser from "cron-parser";

/** A search that repeats: either a 5-field cron expression or a number of hours between runs. */
export interface ScheduleTiming {
  cron: string | null;
  interval_hours: number | null;
  timezone: string;
}

/** The shortest gap allowed between two runs: a schedule is for a regular refresh, not a firehose. */
export const MIN_GAP_MS = 60 * 60 * 1000;

/** The next time a schedule should run after `from`, or null if its timing is not valid. */
export function nextRunAt(t: ScheduleTiming, from: Date): Date | null {
  if (t.interval_hours !== null && t.cron === null) {
    return Number.isInteger(t.interval_hours) && t.interval_hours >= 1 && t.interval_hours <= 8760 ? new Date(from.getTime() + t.interval_hours * 3_600_000) : null;
  }
  if (t.cron === null || t.interval_hours !== null) return null;
  try {
    const it = cronParser.parseExpression(t.cron, { currentDate: from, tz: t.timezone });
    return it.next().toDate();
  } catch {
    return null;
  }
}

/** Plain-words problem with a schedule's timing, or null when it is fine (valid, and never more often than hourly). */
export function checkScheduleTiming(t: ScheduleTiming, now: Date = new Date()): string | null {
  if ((t.cron === null) === (t.interval_hours === null)) return "Choose either a repeat pattern or a number of hours, not both.";
  if (t.cron !== null && t.cron.trim().split(/\s+/).length !== 5) return "A repeat pattern needs five parts, for example 0 9 * * 1 for every Monday at 9am.";
  const first = nextRunAt(t, now);
  if (!first) return t.cron !== null ? "That repeat pattern or time zone is not valid." : "Hours between runs must be a whole number from 1 to 8760.";
  if (t.cron !== null) {
    // Look at the next few runs: the smallest gap between any two must be at least an hour.
    let prev = first;
    for (let i = 0; i < 5; i++) {
      const next = nextRunAt(t, prev);
      if (!next) return "That repeat pattern is not valid.";
      if (next.getTime() - prev.getTime() < MIN_GAP_MS) return "Searches can repeat at most once an hour.";
      prev = next;
    }
  }
  return null;
}
