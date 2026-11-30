import type { Logger } from "pino";
import { QUARRY_DEFAULTS } from "@app/core";
import { createAdminClient } from "@app/db";

/**
 * Deletes what Quarry scraped once it is older than the retention period that applied to the search. The period is the one frozen
 * in the search's settings when it was approved (retentionDays, set by the platform or narrowed by a plan, organization or project),
 * so a later change never silently shortens or lengthens what a customer was promised for an existing search.
 *
 * What goes: the leads (their sources go with them), the progress log, and a research answer. What stays: the job row with its
 * counters, the cost ledger and the record of exports (no scraped content), and the project's seen-lead memory (a company's address
 * and name, used only so repeat searches do not return the same company twice).
 */

type Db = any;
const DAY_MS = 86_400_000;
const BATCH = 50;

interface Candidate {
  id: string;
  finished_at: string;
  settings_snapshot: { retentionDays?: unknown } | null;
}

/** The retention that applies to a search, in days: its own frozen value, else the platform default. */
export function retentionDaysFor(job: Pick<Candidate, "settings_snapshot">): number {
  const v = job.settings_snapshot?.retentionDays;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : QUARRY_DEFAULTS.retentionDays;
}

export function isExpired(job: Candidate, now: Date): boolean {
  return new Date(job.finished_at).getTime() + retentionDaysFor(job) * DAY_MS <= now.getTime();
}

const MAX_PAGES = 10;

export async function runQuarryRetentionTick(log: Logger, db: Db = createAdminClient(), now: Date = new Date()): Promise<number> {
  let purged = 0;
  // Oldest first, a page at a time (up to MAX_PAGES): searches that are old but still inside a long retention period must not
  // crowd out newer ones whose shorter period has already passed.
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let q = db.from("quarry_jobs").select("id, finished_at, settings_snapshot").not("finished_at", "is", null).is("purged_at", null).lte("finished_at", now.toISOString());
    if (after) q = q.gt("finished_at", after);
    const { data, error } = await q.order("finished_at", { ascending: true }).limit(BATCH);
    if (error) {
      log.error({ err: error }, "could not read searches for retention");
      return purged;
    }
    const rows = (data as Candidate[] | null) ?? [];
    for (const job of rows) {
      if (!isExpired(job, now)) continue;
      try {
        // Sources are deleted with their leads (cascade). Stamp the job last, so a failure part-way is retried next tick.
        for (const step of [db.from("quarry_leads").delete().eq("job_id", job.id), db.from("quarry_job_events").delete().eq("job_id", job.id)]) {
          const { error: stepErr } = await step;
          if (stepErr) throw stepErr;
        }
        const { error: stampErr } = await db.from("quarry_jobs").update({ purged_at: now.toISOString(), result: null }).eq("id", job.id);
        if (stampErr) throw stampErr;
        purged += 1;
      } catch (err) {
        log.error({ err, jobId: job.id }, "could not delete an expired search's results; it will be tried again");
      }
    }
    if (rows.length < BATCH) break;
    after = rows[rows.length - 1]!.finished_at;
  }
  if (purged) log.info({ purged }, "deleted expired search results");
  return purged;
}
