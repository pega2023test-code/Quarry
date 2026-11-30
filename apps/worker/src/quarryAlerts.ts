import type { Logger } from "pino";
import { prefsFromRow, wantsAlert } from "@app/core";
import { createAdminClient } from "@app/db";
import { sendWebPush, webPushConfigured, type PushPayload } from "@app/providers";

/**
 * Tells the person who started a search when it has finished or failed, using the same phone alerts and per-person choices as the
 * rest of the app (the "updates" choice, and muted projects). A cancelled search is not news to the person who cancelled it.
 * Where the worker stopped looking is kept in push_state, so a restart neither repeats nor misses alerts, and the first look only
 * records "now" so nobody is flooded with old results.
 */

type Db = any;
export const CURSOR_KEY = "quarry:jobs:cursor";
const MAX_PER_TICK = 50;

interface FinishedJob {
  id: string;
  project_id: string;
  created_by: string | null;
  status: "completed" | "partial" | "failed";
  leads_qualified: number;
  leads_found: number;
  finished_at: string;
  schedule_id: string | null;
}

/** What the alert says. With "hide details" on, it says nothing about the content of the search. */
export function jobAlert(job: Pick<FinishedJob, "id" | "status" | "leads_qualified" | "schedule_id">, hideDetails: boolean): PushPayload {
  const base = { url: `/quarry/${job.id}`, tag: `quarry-job-${job.id}` };
  if (hideDetails) return { title: job.status === "failed" ? "A search needs attention" : "A search has finished", body: "Tap to open it.", ...base };
  if (job.status === "failed") return { title: job.schedule_id ? "A scheduled search stopped" : "Your search stopped", body: "Tap to see what happened.", ...base };
  const n = job.leads_qualified;
  return {
    title: job.schedule_id ? "Your scheduled search has run" : "Your search is ready",
    body: n === 0 ? "No new leads fit your profile this time." : `${n} lead${n === 1 ? " fits" : "s fit"} your profile.`,
    ...base,
  };
}

export async function runQuarryAlertTick(log: Logger, db: Db = createAdminClient(), send: typeof sendWebPush = sendWebPush, enabled: boolean = webPushConfigured()): Promise<number> {
  if (!enabled) return 0;
  const { data: cursorRow } = await db.from("push_state").select("value").eq("key", CURSOR_KEY).maybeSingle();
  const cursor = (cursorRow as { value: string } | null)?.value;
  if (!cursor) {
    await db.from("push_state").upsert({ key: CURSOR_KEY, value: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "key" });
    return 0;
  }

  const { data, error } = await db
    .from("quarry_jobs")
    .select("id, project_id, created_by, status, leads_qualified, leads_found, finished_at, schedule_id")
    .in("status", ["completed", "partial", "failed"])
    .gt("finished_at", cursor)
    .order("finished_at", { ascending: true })
    .limit(MAX_PER_TICK);
  if (error) throw error;
  const jobs = (data as FinishedJob[] | null) ?? [];
  if (!jobs.length) return 0;

  const people = [...new Set(jobs.map((j) => j.created_by).filter((x): x is string => !!x))];
  const [{ data: subs, error: sErr }, { data: prefRows, error: pErr }] = await Promise.all([
    people.length ? db.from("push_subscriptions").select("id, user_id, endpoint, p256dh, auth").in("user_id", people) : { data: [], error: null },
    people.length ? db.from("push_preferences").select("user_id, updates, attention, hide_details, muted_project_ids").in("user_id", people) : { data: [], error: null },
  ]);
  // Without the list of devices nothing can be sent, and the cursor must stay where it is so the alerts are not lost.
  if (sErr) throw sErr;
  if (pErr) log.warn({ message: pErr.message }, "push preferences unreadable; using the defaults");
  const prefs = new Map(((prefRows ?? []) as { user_id: string }[]).map((r) => [r.user_id, prefsFromRow(r as Parameters<typeof prefsFromRow>[0])]));

  let sent = 0;
  for (const job of jobs) {
    if (!job.created_by) continue;
    const p = prefs.get(job.created_by) ?? prefsFromRow(null);
    if (!wantsAlert(p, "updates", job.project_id)) continue;
    for (const s of (subs ?? []) as { id: string; user_id: string; endpoint: string; p256dh: string; auth: string }[]) {
      if (s.user_id !== job.created_by) continue;
      const res = await send(s, jobAlert(job, p.hideDetails));
      if (res.ok) {
        sent += 1;
        await db.from("push_subscriptions").update({ last_sent_at: new Date().toISOString() }).eq("id", s.id);
      } else if (res.gone) await db.from("push_subscriptions").delete().eq("id", s.id);
      else log.warn({ status: res.status, message: res.message, jobId: job.id }, "search alert failed");
    }
  }
  await db.from("push_state").upsert({ key: CURSOR_KEY, value: jobs[jobs.length - 1]!.finished_at, updated_at: new Date().toISOString() }, { onConflict: "key" });
  return sent;
}
