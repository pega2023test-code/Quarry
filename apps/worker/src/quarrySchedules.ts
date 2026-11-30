import type { Logger } from "pino";
import { estimatePlan, loadQuarrySettings } from "@app/core";
import { nextRunAt } from "@app/core/schedule";
import { createAdminClient, reserveQuarryCredits, settleQuarryCredits, type QuarryScheduleRow } from "@app/db";
import { getQuarryRunQueue } from "./queues.js";

/**
 * Starts the searches people scheduled. Each tick finds the schedules that are due, claims each one (moving its next run forward
 * in the same step, so two workers cannot both start it), and creates a job from the plan that was approved when the schedule was
 * made: the job takes its credits like any approved run, then goes to the engine. A run that cannot start (no credits, the plan no
 * longer allows it) is recorded as a failed job with the reason in plain words, so the person sees it instead of silence.
 */

type Db = any;
const MAX_PER_TICK = 20;

export interface ScheduleDeps {
  db: Db;
  enqueue: (jobId: string) => Promise<void>;
  now: () => Date;
}

const defaultDeps = (): ScheduleDeps => ({
  db: createAdminClient(),
  enqueue: async (jobId) => {
    await getQuarryRunQueue().add("quarry-run", { job_id: jobId }, { attempts: 1, removeOnComplete: true, removeOnFail: 200 });
  },
  now: () => new Date(),
});

const REASONS: Record<string, string> = {
  held: "Usage was on hold, so this scheduled search did not run. Resume it on the Billing page.",
  expired: "Your plan had ended, so this scheduled search did not run. Renew it on the Billing page.",
  exhausted: "There were not enough credits for this scheduled search. Add credits on the Billing page.",
};

async function recordFailure(db: Db, jobId: string, message: string): Promise<void> {
  await db.from("quarry_jobs").update({ status: "failed", error_message: message, stop_reason: "error", finished_at: new Date().toISOString() }).eq("id", jobId);
}

/** Creates and queues one run of a schedule. Returns the job id. */
export async function startScheduledRun(deps: ScheduleDeps, schedule: QuarryScheduleRow, log: Logger): Promise<string> {
  const { db } = deps;
  const plan = schedule.plan_snapshot as { use_case?: string; page_budget: number; target_leads: number };
  const settings = await loadQuarrySettings(db, schedule.org_id, schedule.project_id, { maxPagesPerJob: plan.page_budget, maxLeadsPerJob: plan.target_leads });
  const est = estimatePlan(settings, { pageBudget: plan.page_budget, targetLeads: plan.target_leads });

  const { data: created, error } = await db
    .from("quarry_jobs")
    .insert({
      brief_id: schedule.brief_id,
      project_id: schedule.project_id,
      created_by: schedule.created_by,
      status: "queued",
      use_case: plan.use_case ?? null,
      schedule_id: schedule.id,
      // Readable by the project's members, so without the operator's unit costs (the engine reads those from the live settings).
      settings_snapshot: (({ unitCosts: _costs, ...rest }) => rest)(settings),
      budgets: { pageBudget: est.pages, targetLeads: est.targetLeads },
    })
    .select("id")
    .single();
  if (error || !created) throw error ?? new Error("job not created");
  const jobId = (created as { id: string }).id;

  if (!settings.schedulingAllowed || (plan.use_case && !settings.enabledUseCases.includes(plan.use_case))) {
    await recordFailure(db, jobId, "Scheduled searches are no longer switched on for your plan, so this one did not run.");
    return jobId;
  }

  const { data: planRow, error: planErr } = await db
    .from("quarry_plans")
    .insert({ job_id: jobId, version: 1, plan: { ...plan, page_budget: est.pages, target_leads: est.targetLeads, estimated_credits: est.estimatedCredits }, estimated_credits: est.estimatedCredits, created_by: schedule.created_by, approved_by: schedule.created_by, approved_at: deps.now().toISOString() })
    .select("id")
    .single();
  if (planErr || !planRow) throw planErr ?? new Error("plan not created");
  await db.from("quarry_jobs").update({ current_plan_id: (planRow as { id: string }).id }).eq("id", jobId);

  const quota = await reserveQuarryCredits(db, schedule.org_id, jobId, Math.max(1, est.estimatedCredits));
  if (quota !== "ok") {
    await recordFailure(db, jobId, REASONS[quota] ?? REASONS.exhausted!);
    return jobId;
  }
  try {
    await deps.enqueue(jobId);
  } catch (err) {
    log.error({ err, jobId }, "could not queue a scheduled run");
    await settleQuarryCredits(db, jobId, 0).catch((e) => log.error({ err: e, jobId }, "could not give the credits back"));
    await recordFailure(db, jobId, "We couldn't start this scheduled search. It will try again at the next scheduled time.");
  }
  return jobId;
}

export async function runQuarryScheduleTick(log: Logger, deps: ScheduleDeps = defaultDeps()): Promise<number> {
  const { db } = deps;
  const now = deps.now();
  const { data, error } = await db.from("quarry_schedules").select("*").eq("active", true).lte("next_run_at", now.toISOString()).order("next_run_at", { ascending: true }).limit(MAX_PER_TICK);
  if (error) {
    log.error({ err: error }, "could not read due schedules");
    return 0;
  }
  let started = 0;
  for (const s of (data as QuarryScheduleRow[] | null) ?? []) {
    try {
      const next = nextRunAt({ cron: s.cron, interval_hours: s.interval_hours, timezone: s.timezone }, now);
      // Claim: only the worker that moves next_run_at from the value it read gets to start the run. A schedule with timing that no
      // longer parses is paused rather than retried forever.
      const claim = { last_run_at: now.toISOString(), ...(next ? { next_run_at: next.toISOString() } : { active: false }) };
      const { data: won, error: claimErr } = await db.from("quarry_schedules").update(claim).eq("id", s.id).eq("next_run_at", s.next_run_at).select("id");
      if (claimErr) throw claimErr;
      if (!Array.isArray(won) || !won.length) continue;
      await startScheduledRun(deps, s, log);
      started += 1;
    } catch (err) {
      log.error({ err, scheduleId: s.id }, "could not start a scheduled search; it will be tried at its next time");
    }
  }
  return started;
}
