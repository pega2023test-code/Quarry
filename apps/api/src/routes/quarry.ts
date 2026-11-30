import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { createAdminClient, getOrgBilling, selectAll, holdOrgSends, reserveQuarryCredits, settleQuarryCredits, type QuarryJobRow, type QuarryPlanRow } from "@app/db";
import { estimatePlan } from "@app/core";
import { safeFetch, UnsafeUrlError } from "@app/providers";
import { requireProjectWrite } from "../authz.js";
import { buildTable, toCsv, toXlsx, type ExportColumn, type ExportLead } from "../quarry/exportFile.js";
import { loadQuarrySettings } from "../quarry/settings.js";
import { enqueueQuarry, RUN_QUEUE, UNDERSTAND_QUEUE } from "../quarryQueue.js";
import { enforceActorLimits } from "../userRateLimit.js";

/**
 * Quarry's API. Reads run as the signed-in person (row-level security decides what they can see). Everything that STARTS work
 * (a new search, answers, approving a plan, cancelling, refining) first checks write access with requireProjectWrite, then acts
 * with the service role, because no person is allowed to write jobs directly. Jobs move between states with a conditional update
 * ("only if it is still in state X"), so two clicks at once cannot both win.
 */

const uuid = z.string().uuid();
const COLUMN_TYPES = ["text", "url", "number", "date", "email", "boolean", "list"] as const;

const briefInput = z.object({ text: z.string().trim().min(10, "Tell us a little more about what you need.").max(8000) });
const answersInput = z.object({ answers: z.array(z.object({ questionId: uuid, answer: z.string().trim().max(1000) })).min(1).max(3) });
const refineInput = z.object({ instruction: z.string().trim().min(3).max(2000) });
const planEdit = z.object({
  segments: z
    .array(z.object({ id: z.string().trim().min(1).max(60), name: z.string().trim().min(1).max(120), reason: z.string().trim().max(300).default(""), accepted: z.boolean().default(true) }))
    .min(1)
    .max(12)
    .optional(),
  columns: z
    .array(
      z.object({
        key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "Column names use lowercase letters, numbers and underscores."),
        label: z.string().trim().min(1).max(60),
        type: z.enum(COLUMN_TYPES).default("text"),
        description: z.string().trim().max(200).default(""),
        required: z.boolean().default(false),
      })
    )
    .min(1)
    .max(20)
    .optional(),
  queries: z.array(z.string().trim().min(3).max(200)).min(1).max(30).optional(),
  pageBudget: z.number().int().min(1).max(10000).optional(),
  targetLeads: z.number().int().min(1).max(10000).optional(),
});
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).default(0) });
const leadsQuery = listQuery.extend({
  qualified: z.enum(["true", "false"]).optional(),
  minFit: z.coerce.number().int().min(0).max(100).optional(),
  q: z.string().trim().max(100).optional(),
  sort: z.enum(["fit", "newest"]).default("fit"),
});
const exportInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("csv") }),
  z.object({ kind: z.literal("xlsx") }),
  z.object({ kind: z.literal("webhook"), url: z.string().trim().url().max(500) }),
]);
const MAX_WEBHOOK_ROWS = 2000;
const MAX_EXPORT_ROWS = 10_000;
const eventsQuery = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(100) });

const FINISHED = ["completed", "partial", "failed", "cancelled"];

/** A failure the person can read. The real cause goes to the log. */
function fail(req: FastifyRequest, reply: FastifyReply, error: unknown, what: string): FastifyReply {
  const code = (error as { code?: string } | null)?.code;
  if (code === "42501") return reply.code(403).send({ error: "forbidden", message: "You don't have write access to this project." });
  req.log.error({ err: error, what }, "quarry database error");
  return reply.code(500).send({ error: "internal_error", message: "Something went wrong. Please try again." });
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found", message: "We couldn't find that." });

async function readJob(req: FastifyRequest, id: string): Promise<{ job: QuarryJobRow | null; error: unknown }> {
  const { data, error } = await req.supabase.from("quarry_jobs").select("*").eq("id", id).maybeSingle();
  return { job: (data as QuarryJobRow | null) ?? null, error };
}

/** Moves a job from one state to another only if it is still in the expected one. Returns whether this call won. */
async function transition(admin: any, jobId: string, from: string[], patch: Record<string, unknown>): Promise<boolean> {
  const { data, error } = await admin.from("quarry_jobs").update(patch).eq("id", jobId).in("status", from).select("id");
  if (error) throw error;
  return Array.isArray(data) ? data.length > 0 : !!data;
}

const STOPPED = "We couldn't start this just now. Please try again in a moment.";

export const quarryRoutes: FastifyPluginAsync = async (app) => {
  // ---- a new search ----
  app.post("/projects/:projectId/quarry/briefs", async (req, reply) => {
    const { projectId } = z.object({ projectId: uuid }).parse(req.params);
    const { text } = briefInput.parse(req.body);

    const { data: project } = await req.supabase.from("projects").select("id, org_id").eq("id", projectId).maybeSingle();
    if (!project) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, projectId))) return reply;
    if (!(await enforceActorLimits(req, reply, [{ action: "quarry_brief", actor: `user:${req.userId}`, max: 30, windowSeconds: 3600 }]))) return reply;

    const { data: brief, error: briefErr } = await req.supabase.from("quarry_briefs").insert({ project_id: projectId, text, created_by: req.userId }).select("id").single();
    if (briefErr || !brief) return fail(req, reply, briefErr, "create brief");

    const admin = createAdminClient();
    const { data: job, error: jobErr } = await admin
      .from("quarry_jobs")
      .insert({ brief_id: (brief as { id: string }).id, project_id: projectId, created_by: req.userId, status: "understanding", instruction: text })
      .select("id")
      .single();
    if (jobErr || !job) return fail(req, reply, jobErr, "create job");
    const jobId = (job as { id: string }).id;

    try {
      await enqueueQuarry(UNDERSTAND_QUEUE, jobId);
    } catch (err) {
      req.log.error({ err, jobId }, "could not queue the understanding step");
      await admin.from("quarry_jobs").update({ status: "failed", error_message: STOPPED }).eq("id", jobId);
      return reply.code(503).send({ error: "queue_unavailable", message: STOPPED });
    }
    return reply.code(201).send({ jobId, briefId: (brief as { id: string }).id });
  });

  // ---- reading ----
  app.get("/quarry/jobs/:id", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    const { settings_snapshot: _snapshot, ...visible } = job;
    let plan: QuarryPlanRow | null = null;
    if (job.current_plan_id) {
      const { data } = await req.supabase.from("quarry_plans").select("*").eq("id", job.current_plan_id).maybeSingle();
      plan = (data as QuarryPlanRow | null) ?? null;
    }
    const { data: questions } = await req.supabase.from("quarry_questions").select("*").eq("job_id", id).order("round", { ascending: true }).order("created_at", { ascending: true });
    // While a plan waits for approval the page needs the limits that apply, to size the budget slider and show the cost.
    let limits: { maxPagesPerJob: number; maxLeadsPerJob: number; creditsPerQualifiedLead: number; minCreditsPerJob: number } | null = null;
    if (job.status === "awaiting_approval") {
      const s = await loadQuarrySettings(createAdminClient(), job.org_id, job.project_id);
      limits = { maxPagesPerJob: s.maxPagesPerJob, maxLeadsPerJob: s.maxLeadsPerJob, creditsPerQualifiedLead: s.creditsPerQualifiedLead, minCreditsPerJob: s.minCreditsPerJob };
    }
    return { job: visible, plan, questions: questions ?? [], limits };
  });

  app.get("/projects/:projectId/quarry/jobs", async (req, reply) => {
    const { projectId } = z.object({ projectId: uuid }).parse(req.params);
    const { limit, offset } = listQuery.parse(req.query);
    const { data, error, count } = await req.supabase
      .from("quarry_jobs")
      .select("id, status, use_case, created_at, finished_at, leads_found, leads_qualified, credits_reserved, credits_used, stop_reason, parent_job_id, schedule_id, quarry_briefs(text)", { count: "exact" })
      .eq("project_id", projectId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) return fail(req, reply, error, "list jobs");
    return { jobs: data ?? [], total: count ?? 0 };
  });

  app.get("/quarry/jobs/:id/events", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { after, limit } = eventsQuery.parse(req.query);
    const { data, error } = await req.supabase.from("quarry_job_events").select("id, stage, level, message, data, created_at").eq("job_id", id).gt("id", after).order("id", { ascending: true }).limit(limit);
    if (error) return fail(req, reply, error, "list events");
    return { events: data ?? [] };
  });

  app.get("/quarry/jobs/:id/leads", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const q = leadsQuery.parse(req.query);
    let query = req.supabase.from("quarry_leads").select("id, fields, fit_score, fit_reason, qualified, created_at", { count: "exact" }).eq("job_id", id);
    if (q.qualified) query = query.eq("qualified", q.qualified === "true");
    if (q.minFit !== undefined) query = query.gte("fit_score", q.minFit);
    // The fingerprint is the normalised domain and name, so it finds a company by either.
    if (q.q) query = query.ilike("fingerprint", `%${q.q.toLowerCase().replace(/[%_,()]/g, " ")}%`);
    query = q.sort === "fit" ? query.order("fit_score", { ascending: false, nullsFirst: false }).order("id", { ascending: true }) : query.order("created_at", { ascending: false }).order("id", { ascending: true });
    const { data, error, count } = await query.range(q.offset, q.offset + q.limit - 1);
    if (error) return fail(req, reply, error, "list leads");
    const leads = (data ?? []) as { id: string }[];
    const sources: Record<string, Record<string, { url: string; evidence: string | null; confidence: number | null }[]>> = {};
    if (leads.length) {
      const { data: src } = await req.supabase.from("quarry_lead_sources").select("lead_id, field, url, evidence, confidence").in(
        "lead_id",
        leads.map((l) => l.id)
      );
      for (const s of (src ?? []) as { lead_id: string; field: string; url: string; evidence: string | null; confidence: number | null }[]) {
        ((sources[s.lead_id] ??= {})[s.field] ??= []).push({ url: s.url, evidence: s.evidence, confidence: s.confidence });
      }
    }
    return { leads: leads.map((l) => ({ ...l, sources: sources[l.id] ?? {} })), total: count ?? 0 };
  });

  // ---- export: a file (or a web address) with every value and where it came from ----
  // A file needs only reading rights (a viewer may download what they can see). Sending results to a web address sends data
  // out of the product, so it needs write access, the plan's permission, and only goes to a public https address.
  app.post("/quarry/jobs/:id/exports", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const input = exportInput.parse(req.body);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    const admin = createAdminClient();
    const isWebhook = input.kind === "webhook";
    if (isWebhook) {
      if (!(await requireProjectWrite(req, reply, job.project_id))) return reply;
      const settings = await loadQuarrySettings(admin, job.org_id, job.project_id);
      if (!settings.webhookExportAllowed) return reply.code(403).send({ error: "not_allowed", message: "Sending results to a web address is not switched on for your plan." });
    }
    if (!(await enforceActorLimits(req, reply, [{ action: isWebhook ? "quarry_webhook" : "quarry_export", actor: `user:${req.userId}`, max: isWebhook ? 10 : 30, windowSeconds: 3600 }]))) return reply;

    const { data: planRow } = job.current_plan_id ? await req.supabase.from("quarry_plans").select("plan").eq("id", job.current_plan_id).maybeSingle() : { data: null };
    const columns = (((planRow as { plan?: { columns?: ExportColumn[] } } | null)?.plan?.columns) ?? []).map((c) => ({ key: c.key, label: c.label }));
    let rows: { id: string; fields: Record<string, unknown>; fit_score: number | null; fit_reason: string | null; qualified: boolean }[];
    try {
      rows = await selectAll(
        (from, to) => req.supabase.from("quarry_leads").select("id, fields, fit_score, fit_reason, qualified").eq("job_id", id).order("fit_score", { ascending: false, nullsFirst: false }).order("id", { ascending: true }).range(from, to),
        { max: isWebhook ? MAX_WEBHOOK_ROWS : MAX_EXPORT_ROWS }
      );
    } catch (err) {
      return fail(req, reply, err, "export leads");
    }
    const sourcesByLead = new Map<string, ExportLead["sources"]>();
    for (let i = 0; i < rows.length; i += 200) {
      const { data: src } = await req.supabase.from("quarry_lead_sources").select("lead_id, field, url, evidence, confidence").in("lead_id", rows.slice(i, i + 200).map((r) => r.id));
      for (const s of (src ?? []) as { lead_id: string; field: string; url: string; evidence: string | null; confidence: number | null }[]) {
        const m = sourcesByLead.get(s.lead_id) ?? {};
        (m[s.field] ??= []).push({ url: s.url, evidence: s.evidence, confidence: s.confidence });
        sourcesByLead.set(s.lead_id, m);
      }
    }
    const leads: ExportLead[] = rows.map((r) => ({ ...r, sources: sourcesByLead.get(r.id) ?? {} }));

    const record = async (kind: string, url: string | null) => {
      // A record of who exported what, for the audit trail. A failure to write it must not stop the export. A web address is
      // recorded by host only: the full address may carry a secret.
      const { error: logErr } = await admin.from("quarry_exports").insert({ job_id: id, kind, status: "ready", url, row_count: rows.length, created_by: req.userId });
      if (logErr) req.log.warn({ err: logErr, jobId: id }, "could not record the export");
    };

    if (input.kind === "webhook") {
      const payload = JSON.stringify({ job_id: id, exported_at: new Date().toISOString(), columns, leads: leads.map((l) => ({ fit_score: l.fit_score, fit_reason: l.fit_reason, qualified: l.qualified, fields: l.fields, sources: l.sources })) });
      let target: URL;
      try {
        target = new URL(input.url);
        const res = await safeFetch(input.url, { method: "POST", body: payload, headers: { "content-type": "application/json" }, timeoutMs: 15_000, maxBytes: 64 * 1024 });
        if (!res.ok) return reply.code(502).send({ error: "webhook_rejected", message: `That address did not accept the results (it answered ${res.status}).` });
      } catch (err) {
        if (err instanceof UnsafeUrlError) return reply.code(400).send({ error: "unsafe_url", message: "That address cannot be used. It must be a public https address." });
        req.log.warn({ err, jobId: id }, "webhook export failed");
        return reply.code(502).send({ error: "webhook_unreachable", message: "We couldn't reach that address. Check it and try again." });
      }
      await record("webhook", target.host);
      return { ok: true, sent: leads.length };
    }

    const table = buildTable(columns, leads);
    const file = input.kind === "csv" ? toCsv(table) : await toXlsx(table);
    await record(input.kind, null);
    reply.header("Content-Type", input.kind === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    reply.header("Content-Disposition", `attachment; filename="quarry-${id.slice(0, 8)}.${input.kind}"`);
    reply.header("Cache-Control", "no-store");
    return reply.send(file);
  });

  // ---- answers: resume the understanding ----
  app.post("/quarry/jobs/:id/answers", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { answers } = answersInput.parse(req.body);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, job.project_id))) return reply;
    if (job.status !== "awaiting_input") return reply.code(409).send({ error: "wrong_state", message: "This search is not waiting for answers." });

    const admin = createAdminClient();
    const now = new Date().toISOString();
    for (const a of answers) {
      const { error: upErr } = await admin.from("quarry_questions").update({ answer: a.answer || null, answered_by: req.userId, answered_at: now }).eq("id", a.questionId).eq("job_id", id);
      if (upErr) return fail(req, reply, upErr, "save answer");
    }
    if (!(await transition(admin, id, ["awaiting_input"], { status: "understanding" }))) return reply.code(409).send({ error: "wrong_state", message: "This search has already moved on." });
    try {
      await enqueueQuarry(UNDERSTAND_QUEUE, id);
    } catch (err) {
      req.log.error({ err, jobId: id }, "could not queue the understanding step");
      await transition(admin, id, ["understanding"], { status: "awaiting_input" });
      return reply.code(503).send({ error: "queue_unavailable", message: STOPPED });
    }
    return { status: "understanding" };
  });

  // ---- plan edits: always a new version, re-estimated from the limits ----
  app.put("/quarry/jobs/:id/plan", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const edit = planEdit.parse(req.body);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, job.project_id))) return reply;
    if (job.status !== "awaiting_approval" || !job.current_plan_id) return reply.code(409).send({ error: "wrong_state", message: "This plan can no longer be edited." });

    const admin = createAdminClient();
    const { data: prevRow } = await admin.from("quarry_plans").select("*").eq("id", job.current_plan_id).eq("job_id", id).maybeSingle();
    const prev = prevRow as QuarryPlanRow | null;
    if (!prev) return notFound(reply);
    const plan = structuredClone(prev.plan) as Record<string, any>;

    if (edit.segments) {
      if (!edit.segments.some((s) => s.accepted)) return reply.code(400).send({ error: "validation_error", message: "Keep at least one segment." });
      plan.segments = edit.segments.map((s, i) => ({ id: s.id, name: s.name, reason: s.reason, rank: i + 1, accepted: s.accepted }));
    }
    if (edit.columns) {
      // A person's contact details can only come from a data provider; the person cannot switch that rule off.
      const enrichment = new Set<string>((plan.columns as { key: string; from_enrichment?: boolean }[]).filter((c) => c.from_enrichment).map((c) => c.key));
      const seen = new Set<string>();
      plan.columns = edit.columns
        .filter((c) => !seen.has(c.key) && seen.add(c.key))
        .map((c) => ({ ...c, from_enrichment: enrichment.has(c.key) }));
    }
    if (edit.queries) plan.queries = [...new Set(edit.queries.map((s) => s.replace(/\s+/g, " ")))];
    const settings = await loadQuarrySettings(admin, job.org_id, job.project_id);
    const est = estimatePlan(settings, { pageBudget: edit.pageBudget ?? plan.page_budget, targetLeads: edit.targetLeads ?? plan.target_leads });
    Object.assign(plan, { page_budget: est.pages, target_leads: est.targetLeads, expected_leads: est.expectedLeads, estimated_credits: est.estimatedCredits });

    const { data: saved, error: insErr } = await admin.from("quarry_plans").insert({ job_id: id, version: prev.version + 1, plan, estimated_credits: est.estimatedCredits, created_by: req.userId }).select("*").single();
    if (insErr) {
      if ((insErr as { code?: string }).code === "23505") return reply.code(409).send({ error: "conflict", message: "The plan was changed somewhere else. Reload and try again." });
      return fail(req, reply, insErr, "save plan");
    }
    const ok = await transition(admin, id, ["awaiting_approval"], { current_plan_id: (saved as QuarryPlanRow).id, budgets: { pageBudget: est.pages, targetLeads: est.targetLeads } });
    if (!ok) return reply.code(409).send({ error: "wrong_state", message: "This plan can no longer be edited." });
    return { plan: saved };
  });

  // ---- approve: reserve credits, then run ----
  app.post("/quarry/jobs/:id/approve", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, job.project_id))) return reply;
    if (!(await enforceActorLimits(req, reply, [{ action: "quarry_approve", actor: `user:${req.userId}`, max: 20, windowSeconds: 60 }]))) return reply;
    if (job.status !== "awaiting_approval" || !job.current_plan_id) return reply.code(409).send({ error: "wrong_state", message: "This search is not waiting for approval." });

    const admin = createAdminClient();
    const { data: planRow } = await admin.from("quarry_plans").select("*").eq("id", job.current_plan_id).eq("job_id", id).maybeSingle();
    const plan = planRow as QuarryPlanRow | null;
    if (!plan) return notFound(reply);
    const p = plan.plan as { page_budget: number; target_leads: number };

    // The limits that apply to this run, frozen now: the job's own budget can only narrow them.
    const settings = await loadQuarrySettings(admin, job.org_id, job.project_id, { maxPagesPerJob: p.page_budget, maxLeadsPerJob: p.target_leads });
    if (job.use_case && !settings.enabledUseCases.includes(job.use_case)) return reply.code(403).send({ error: "not_allowed", message: "This kind of search is not switched on for your plan." });
    const amount = Math.max(1, plan.estimated_credits);

    // Claim the job first (only one approval can win), then take the credits, then queue.
    const budgets = { pageBudget: p.page_budget, targetLeads: p.target_leads };
    // The snapshot is readable by the project's members, so it carries the limits and the customer-facing rate but NOT the operator's unit costs.
    const { unitCosts: _operatorCosts, ...snapshot } = settings;
    if (!(await transition(admin, id, ["awaiting_approval"], { status: "queued", settings_snapshot: snapshot, budgets }))) {
      return reply.code(409).send({ error: "wrong_state", message: "This search was already approved or changed." });
    }
    const release = () => transition(admin, id, ["queued"], { status: "awaiting_approval", settings_snapshot: null });

    let quota;
    try {
      quota = await reserveQuarryCredits(admin, job.org_id, id, amount);
    } catch (err) {
      req.log.error({ err, jobId: id }, "could not reserve credits");
      await release();
      return reply.code(503).send({ error: "unavailable", message: STOPPED });
    }
    if (quota !== "ok") {
      await release();
      if (quota === "expired") await holdOrgSends(admin, job.org_id, "expired");
      const billing = await getOrgBilling(admin, job.org_id);
      const message =
        quota === "expired"
          ? "Your plan has ended. Renew it on the Billing page to continue."
          : quota === "held"
            ? "Usage is on hold. Resume it on the Billing page."
            : `This search can use up to ${amount} credits and you have ${billing?.balance ?? 0}. Lower the lead target, or add credits on the Billing page.`;
      return reply.code(402).send({ error: "plan_limit", reason: quota, message });
    }

    await admin.from("quarry_plans").update({ approved_by: req.userId, approved_at: new Date().toISOString() }).eq("id", plan.id);
    try {
      await enqueueQuarry(RUN_QUEUE, id);
    } catch (err) {
      req.log.error({ err, jobId: id }, "could not queue the run");
      await settleQuarryCredits(admin, id, 0).catch((e) => req.log.error({ err: e, jobId: id }, "could not give the credits back"));
      await release();
      return reply.code(503).send({ error: "queue_unavailable", message: STOPPED });
    }
    return { status: "queued", creditsReserved: amount };
  });

  // ---- cancel ----
  app.post("/quarry/jobs/:id/cancel", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, job.project_id))) return reply;
    if (FINISHED.includes(job.status)) return reply.code(409).send({ error: "wrong_state", message: "This search has already finished." });

    const admin = createAdminClient();
    const now = new Date().toISOString();
    if (job.status === "running") {
      // The engine stops at its next check, keeps what it found and settles the credits itself.
      await admin.from("quarry_jobs").update({ cancel_requested: true }).eq("id", id).eq("status", "running");
      return { status: "cancelling" };
    }
    // Not started yet (or only thinking): end it now. Credits reserved for a queued run go back in full.
    const won = await transition(admin, id, ["draft", "understanding", "awaiting_input", "planning", "awaiting_approval", "queued"], { status: "cancelled", cancel_requested: true, finished_at: now, stop_reason: "cancelled" });
    if (!won) return reply.code(409).send({ error: "wrong_state", message: "This search has already moved on. Try again." });
    if (job.credits_reserved > 0) await settleQuarryCredits(admin, id, 0).catch((err) => req.log.error({ err, jobId: id }, "could not give the credits back"));
    return { status: "cancelled" };
  });

  // ---- refine: a follow-up job from the same brief ----
  app.post("/quarry/jobs/:id/refine", async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { instruction } = refineInput.parse(req.body);
    const { job, error } = await readJob(req, id);
    if (error) return fail(req, reply, error, "read job");
    if (!job) return notFound(reply);
    if (!(await requireProjectWrite(req, reply, job.project_id))) return reply;
    if (!FINISHED.includes(job.status)) return reply.code(409).send({ error: "wrong_state", message: "You can refine a search once it has finished." });
    if (!(await enforceActorLimits(req, reply, [{ action: "quarry_brief", actor: `user:${req.userId}`, max: 30, windowSeconds: 3600 }]))) return reply;

    const admin = createAdminClient();
    let base = job.instruction;
    if (!base) {
      const { data: brief } = await admin.from("quarry_briefs").select("text").eq("id", job.brief_id).maybeSingle();
      base = (brief as { text: string } | null)?.text ?? "";
    }
    const { data: created, error: insErr } = await admin
      .from("quarry_jobs")
      .insert({ brief_id: job.brief_id, project_id: job.project_id, created_by: req.userId, status: "understanding", parent_job_id: id, instruction: `${base}\n\nRefinement: ${instruction}` })
      .select("id")
      .single();
    if (insErr || !created) return fail(req, reply, insErr, "refine");
    const newId = (created as { id: string }).id;
    try {
      await enqueueQuarry(UNDERSTAND_QUEUE, newId);
    } catch (err) {
      req.log.error({ err, jobId: newId }, "could not queue the understanding step");
      await admin.from("quarry_jobs").update({ status: "failed", error_message: STOPPED }).eq("id", newId);
      return reply.code(503).send({ error: "queue_unavailable", message: STOPPED });
    }
    return reply.code(201).send({ jobId: newId });
  });
};
