import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { checkScheduleTiming, nextRunAt } from "@app/core/schedule";
import { createAdminClient, type QuarryJobRow, type QuarryScheduleRow } from "@app/db";
import { requireProjectWrite } from "../authz.js";
import { loadQuarrySettings } from "../quarry/settings.js";
import { enforceActorLimits } from "../userRateLimit.js";

/**
 * Searches that repeat. A schedule is a copy of an approved plan plus a repeat pattern; the worker starts a new run when it is
 * due (reserving credits like any other run) and tells the person who set it up when it finishes. Reads run as the signed-in
 * person (row-level security). Writes are made with the service role AFTER the checks here (write access, the plan's permission, the
 * cap and the timing): the table has no write policy, so nobody can skip those checks by writing rows directly.
 */

const uuid = z.string().uuid();
const MAX_SCHEDULES_PER_PROJECT = 10;
const timing = {
  cron: z.string().trim().min(9).max(100).nullable().optional(),
  intervalHours: z.number().int().min(1).max(8760).nullable().optional(),
  timezone: z.string().trim().min(1).max(60).optional(),
};
const createInput = z.object({ jobId: uuid, ...timing });
const patchInput = z.object({ active: z.boolean().optional(), ...timing });

function fail(req: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply {
  if ((error as { code?: string } | null)?.code === "42501") return reply.code(403).send({ error: "forbidden", message: "You don't have write access to this project." });
  req.log.error({ err: error }, "quarry schedule database error");
  return reply.code(500).send({ error: "internal_error", message: "Something went wrong. Please try again." });
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found", message: "We couldn't find that." });
const invalid = (reply: FastifyReply, message: string) => reply.code(400).send({ error: "validation_error", message });

export const quarrySchedulesRoutes: FastifyPluginAsync = async (app) => {
  app.get("/projects/:projectId/quarry/schedules", async (req, reply) => {
    const { projectId } = z.object({ projectId: uuid }).parse(req.params);
    const { data, error } = await req.supabase
      .from("quarry_schedules")
      .select("id, brief_id, cron, interval_hours, timezone, active, next_run_at, last_run_at, created_at, quarry_briefs(text)")
      .eq("project_id", projectId)
      .order("created_at", { ascending: false });
    if (error) return fail(req, reply, error);
    return { schedules: data ?? [] };
  });

  app.post("/projects/:projectId/quarry/schedules", async (req, reply) => {
    const { projectId } = z.object({ projectId: uuid }).parse(req.params);
    const input = createInput.parse(req.body);
    const { data: project } = await req.supabase.from("projects").select("id, org_id").eq("id", projectId).maybeSingle();
    if (!project) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, projectId))) return reply;
    if (!(await enforceActorLimits(req, reply, [{ action: "quarry_schedule", actor: `user:${req.userId}`, max: 20, windowSeconds: 3600 }]))) return reply;

    const { data: jobRow } = await req.supabase.from("quarry_jobs").select("*").eq("id", input.jobId).eq("project_id", projectId).maybeSingle();
    const job = jobRow as QuarryJobRow | null;
    if (!job) return notFound(reply);
    if ((job.status !== "completed" && job.status !== "partial") || !job.current_plan_id) return invalid(reply, "You can schedule a search once it has finished.");

    const settings = await loadQuarrySettings(createAdminClient(), job.org_id, projectId);
    if (!settings.schedulingAllowed) return reply.code(403).send({ error: "not_allowed", message: "Scheduled searches are not switched on for your plan." });

    const t = { cron: input.cron ?? null, interval_hours: input.intervalHours ?? null, timezone: input.timezone ?? "Asia/Kolkata" };
    const problem = checkScheduleTiming(t);
    if (problem) return invalid(reply, problem);

    const { count } = await req.supabase.from("quarry_schedules").select("id", { count: "exact", head: true }).eq("project_id", projectId).eq("active", true);
    if ((count ?? 0) >= MAX_SCHEDULES_PER_PROJECT) return invalid(reply, `A project can have up to ${MAX_SCHEDULES_PER_PROJECT} active schedules. Pause one first.`);

    const { data: planRow } = await req.supabase.from("quarry_plans").select("plan").eq("id", job.current_plan_id).maybeSingle();
    if (!planRow) return notFound(reply);
    const { data, error } = await createAdminClient()
      .from("quarry_schedules")
      .insert({
        project_id: projectId,
        brief_id: job.brief_id,
        created_by: req.userId,
        plan_snapshot: (planRow as { plan: Record<string, unknown> }).plan,
        cron: t.cron,
        interval_hours: t.interval_hours,
        timezone: t.timezone,
        active: true,
        next_run_at: nextRunAt(t, new Date())!.toISOString(),
      })
      .select("*")
      .single();
    if (error) return fail(req, reply, error);
    return reply.code(201).send({ schedule: data });
  });

  app.patch("/quarry/schedules/:id", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const input = patchInput.parse(req.body);
    const { data: row } = await req.supabase.from("quarry_schedules").select("*").eq("id", id).maybeSingle();
    const current = row as QuarryScheduleRow | null;
    if (!current) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, current.project_id))) return reply;

    const patch: Record<string, unknown> = {};
    const timingChanged = input.cron !== undefined || input.intervalHours !== undefined || input.timezone !== undefined;
    const t = {
      cron: input.cron !== undefined ? input.cron : input.intervalHours != null ? null : current.cron,
      interval_hours: input.intervalHours !== undefined ? input.intervalHours : input.cron != null ? null : current.interval_hours,
      timezone: input.timezone ?? current.timezone,
    };
    if (timingChanged) {
      const problem = checkScheduleTiming(t);
      if (problem) return invalid(reply, problem);
      Object.assign(patch, { cron: t.cron, interval_hours: t.interval_hours, timezone: t.timezone });
    }
    if (input.active !== undefined) {
      patch.active = input.active;
      if (input.active) {
        const settings = await loadQuarrySettings(createAdminClient(), current.org_id, current.project_id);
        if (!settings.schedulingAllowed) return reply.code(403).send({ error: "not_allowed", message: "Scheduled searches are not switched on for your plan." });
      }
    }
    if (timingChanged || input.active === true) patch.next_run_at = nextRunAt(t, new Date())!.toISOString();
    if (!Object.keys(patch).length) return { schedule: current };
    const { data, error } = await createAdminClient().from("quarry_schedules").update(patch).eq("id", id).eq("project_id", current.project_id).select("*").single();
    if (error) return fail(req, reply, error);
    return { schedule: data };
  });

  app.delete("/quarry/schedules/:id", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { data: row } = await req.supabase.from("quarry_schedules").select("id, project_id").eq("id", id).maybeSingle();
    const current = row as { id: string; project_id: string } | null;
    if (!current) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, current.project_id))) return reply;
    const { error } = await createAdminClient().from("quarry_schedules").delete().eq("id", id).eq("project_id", current.project_id);
    if (error) return fail(req, reply, error);
    return { ok: true };
  });
};
