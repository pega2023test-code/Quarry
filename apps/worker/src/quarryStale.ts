import type { Logger } from "pino";
import { QUARRY_DEFAULTS } from "@app/core";
import { createAdminClient, settleQuarryCredits } from "@app/db";

/**
 * Recovers searches the engine can no longer finish. A running search updates its row every few pages, so one that has been silent
 * for a long time lost its engine (a crash or a redeploy). It is ended as failed with what it found kept, and its credits are settled
 * the way the engine would have: qualified leads are billed, the rest is returned. A search that was approved but never started
 * (the queue lost it) gets all its credits back.
 */

type Db = any;
export const RUNNING_SILENT_MS = 20 * 60 * 1000;
export const QUEUED_SILENT_MS = 60 * 60 * 1000;
const MESSAGE = "This search stopped unexpectedly. What it found so far is kept, and credits it did not use were returned.";
const NEVER_STARTED = "This search could not be started. No credits were used.";

interface Stuck {
  id: string;
  status: "running" | "queued";
  credits_reserved: number;
  pages_fetched: number;
  leads_qualified: number;
  settings_snapshot: { creditsPerQualifiedLead?: unknown; minCreditsPerJob?: unknown } | null;
}

/** What a stalled running search is billed: qualified leads at the rate it was approved with, and the minimum once it had done work. */
export function billableCredits(job: Pick<Stuck, "pages_fetched" | "leads_qualified" | "settings_snapshot">): number {
  const rate = typeof job.settings_snapshot?.creditsPerQualifiedLead === "number" ? job.settings_snapshot.creditsPerQualifiedLead : QUARRY_DEFAULTS.creditsPerQualifiedLead;
  const min = typeof job.settings_snapshot?.minCreditsPerJob === "number" ? job.settings_snapshot.minCreditsPerJob : QUARRY_DEFAULTS.minCreditsPerJob;
  return Math.max(Math.round(job.leads_qualified * rate), job.pages_fetched > 0 ? min : 0);
}

export async function runQuarryStaleTick(log: Logger, db: Db = createAdminClient(), now: Date = new Date()): Promise<number> {
  let recovered = 0;
  for (const [status, silentMs] of [["running", RUNNING_SILENT_MS], ["queued", QUEUED_SILENT_MS]] as const) {
    const cutoff = new Date(now.getTime() - silentMs).toISOString();
    const { data, error } = await db.from("quarry_jobs").select("id, status, credits_reserved, pages_fetched, leads_qualified, settings_snapshot").eq("status", status).lt("updated_at", cutoff).limit(50);
    if (error) {
      log.error({ err: error }, "could not look for stalled searches");
      continue;
    }
    for (const job of (data as Stuck[] | null) ?? []) {
      try {
        // Only the one that moves it out of this state (and still silent) settles it, so a search that just woke up is left alone.
        const { data: won, error: upErr } = await db
          .from("quarry_jobs")
          .update({ status: "failed", stop_reason: "error", error_message: status === "running" ? MESSAGE : NEVER_STARTED, finished_at: now.toISOString() })
          .eq("id", job.id)
          .eq("status", status)
          .lt("updated_at", cutoff)
          .select("id");
        if (upErr) throw upErr;
        if (!Array.isArray(won) || !won.length) continue;
        if (job.credits_reserved > 0) await settleQuarryCredits(db, job.id, status === "running" ? billableCredits(job) : 0);
        recovered += 1;
      } catch (err) {
        log.error({ err, jobId: job.id }, "could not recover a stalled search; it will be tried again");
      }
    }
  }
  if (recovered) log.warn({ recovered }, "ended stalled searches");
  return recovered;
}
