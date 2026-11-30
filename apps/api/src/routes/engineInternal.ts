import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { createAdminClient, decryptCredentials, getPlatformAiConnection, loadMasterKey, rowToEnvelope, usePlatformAiForOrg } from "@app/db";
import { AI_DEFAULT_MODELS } from "@app/providers";
import { estimateTokens, getAiConnections as listOwnAiConnections, selectProviderAndModel } from "../aiRouter.js";
import { loadQuarrySettings } from "../quarry/settings.js";
import { enforceActorLimits } from "../userRateLimit.js";

/**
 * POST /internal/v1/engine/credentials: the only way the engine gets a decrypted key.
 *
 *  - Not for browsers: it needs ENGINE_INTERNAL_TOKEN (compared in constant time), it is registered before the CORS plugin so
 *    it never answers a browser's cross-origin request, and it is rate-limited by caller and by job.
 *  - The engine names a JOB, never an organization. The organization comes from the job's own row, and the job must be
 *    in a working state (understanding, planning, running), so a leaked token cannot read keys for jobs that are not active.
 *  - Order for every kind: the organization's own key first; then, where the platform offers one, the platform's key (for AI,
 *    only within the organization's monthly allowance, counted once per job).
 *  - Keys are returned over this one call and never logged, stored or put in a queue.
 */

const ACTIVE_STATES = ["understanding", "planning", "running"];
const input = z.object({
  job_id: z.string().uuid(),
  kind: z.string().regex(/^(llm|search|apify|enrichment:[a-z0-9_-]{1,40})$/),
  role: z.enum(["strong", "fast"]).optional(),
  provider: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional(),
});

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Constant-time compare that also hides the length. */
export function tokensMatch(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected)) && expected.length > 0;
}

function masterKey() {
  return loadMasterKey(process.env.CREDENTIAL_VAULT_MASTER_KEY);
}

function open(row: object): Record<string, string> | null {
  try {
    return JSON.parse(decryptCredentials(rowToEnvelope(row as never), masterKey()));
  } catch {
    return null;
  }
}

/** Jobs whose platform AI allowance has already been counted: one count per job, however many roles it asks for. */
const platformAiCounted = new Map<string, number>();
const COUNTED_TTL_MS = 6 * 60 * 60 * 1000;

function markCounted(jobId: string) {
  const now = Date.now();
  for (const [k, t] of platformAiCounted) if (now - t > COUNTED_TTL_MS) platformAiCounted.delete(k);
  platformAiCounted.set(jobId, now);
}

/** Exposed for tests. */
export function resetEngineCredentialStateForTests(): void {
  platformAiCounted.clear();
}

export const engineInternalRoutes: FastifyPluginAsync = async (app) => {
  app.post("/internal/v1/engine/credentials", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const expected = process.env.ENGINE_INTERNAL_TOKEN ?? "";
    if (!expected) return reply.code(503).send({ error: "unavailable", message: "Not configured." });
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    // Too many wrong tokens from one address is slowed before it can be guessed at.
    if (!(await enforceActorLimits(req, reply, [{ action: "engine_cred_ip", actor: `ip:${req.ip}`, max: 600, windowSeconds: 60 }]))) return reply;
    if (!tokensMatch(bearer, expected)) return reply.code(401).send({ error: "unauthorized", message: "Not allowed." });

    const body = input.parse(req.body);
    if (!(await enforceActorLimits(req, reply, [{ action: "engine_cred_job", actor: `job:${body.job_id}`, max: 60, windowSeconds: 60 }]))) return reply;

    const admin = createAdminClient();
    const { data: job } = await admin.from("quarry_jobs").select("id, org_id, project_id, status").eq("id", body.job_id).maybeSingle();
    const row = job as { id: string; org_id: string; project_id: string; status: string } | null;
    if (!row) return reply.code(404).send({ error: "not_found", message: "That job does not exist." });
    if (!ACTIVE_STATES.includes(row.status)) return reply.code(409).send({ error: "job_not_active", message: "That job is not running." });
    const orgId = row.org_id;

    const settings = await loadQuarrySettings(admin, orgId, row.project_id);
    const send = (provider: string, source: "org" | "platform", credentials: Record<string, string>, model?: string) =>
      reply.send({ provider, source, credentials, ...(model ? { model } : {}) });
    const none = () => reply.code(404).send({ error: "no_credential", message: "No key is connected for this." });

    // ---- LLM ----
    if (body.kind === "llm") {
      const task = body.role === "fast" ? "quarry_fast" : "quarry_strong";
      let connections = await listOwnAiConnections(admin, orgId, { ownOnly: true });
      let source: "org" | "platform" = "org";
      if (!connections.length) {
        source = "platform";
        const conn = platformAiCounted.has(row.id) ? await getPlatformAiConnection(admin, process.env.CREDENTIAL_VAULT_MASTER_KEY) : await usePlatformAiForOrg(admin, orgId, process.env.CREDENTIAL_VAULT_MASTER_KEY);
        if (conn) markCounted(row.id);
        connections = conn ? [conn] : [];
      }
      if (!connections.length) return none();
      const picked = await selectProviderAndModel(admin, connections, task, estimateTokens("", 2000));
      const { apiKey, model } = picked.credentials;
      if (!apiKey) return none();
      return send(picked.provider, source, { apiKey }, model || AI_DEFAULT_MODELS[picked.provider]);
    }

    // ---- search / apify / enrichment: the organization's connection, else the platform's key ----
    const [kind, sub] = body.kind.split(":") as ["search" | "apify" | "enrichment", string | undefined];
    if (kind === "apify" && !settings.fetchBackends.includes("apify")) {
      return reply.code(403).send({ error: "not_allowed", message: "Apify is not enabled for this plan." });
    }
    const wantedProvider = kind === "enrichment" ? sub : kind === "apify" ? "apify" : body.provider ?? settings.searchProvider;
    if (!wantedProvider) return none();

    const { data: conns } = await admin.from("provider_connections").select("*").eq("org_id", orgId).eq("kind", kind).eq("provider", wantedProvider).eq("status", "connected");
    for (const c of (conns as object[] | null) ?? []) {
      const creds = open(c);
      if (creds?.apiKey) return send(wantedProvider, "org", { apiKey: creds.apiKey });
    }
    const platformKey = kind === "search" ? `quarry_search_${wantedProvider}` : kind === "apify" ? "quarry_apify" : `quarry_enrichment_${wantedProvider}`;
    const { data: pc } = await admin.from("platform_credentials").select("*").eq("key", platformKey).maybeSingle();
    if (pc) {
      const creds = open(pc);
      if (creds?.apiKey) return send(wantedProvider, "platform", { apiKey: creds.apiKey });
    }
    return none();
  });
};
