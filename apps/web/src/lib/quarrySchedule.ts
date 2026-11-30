/** The repeat choices offered when scheduling a search. Each is either a cron pattern (9am in the chosen time zone) or hours between runs. */
export interface RepeatChoice {
  id: string;
  label: string;
  cron: string | null;
  intervalHours: number | null;
}

export const REPEAT_CHOICES: RepeatChoice[] = [
  { id: "daily", label: "Every day at 9am", cron: "0 9 * * *", intervalHours: null },
  { id: "weekdays", label: "Every weekday at 9am", cron: "0 9 * * 1-5", intervalHours: null },
  { id: "weekly", label: "Every Monday at 9am", cron: "0 9 * * 1", intervalHours: null },
  { id: "monthly", label: "On the 1st of each month at 9am", cron: "0 9 1 * *", intervalHours: null },
  { id: "12h", label: "Every 12 hours", cron: null, intervalHours: 12 },
  { id: "72h", label: "Every 3 days", cron: null, intervalHours: 72 },
];

/** A schedule's timing in words a person reads. */
export function describeTiming(t: { cron: string | null; interval_hours: number | null }): string {
  const choice = REPEAT_CHOICES.find((c) => (c.cron !== null && c.cron === t.cron) || (c.intervalHours !== null && c.intervalHours === t.interval_hours));
  if (choice) return choice.label;
  if (t.interval_hours) return t.interval_hours % 24 === 0 ? `Every ${t.interval_hours / 24} days` : `Every ${t.interval_hours} hours`;
  return t.cron ? `Pattern ${t.cron}` : "Not set";
}
