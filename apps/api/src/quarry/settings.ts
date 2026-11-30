import { resolveQuarrySettings, type QuarrySettings, type SettingsLevel } from "@app/core";

type Db = any;

/** The stored settings of one level (null when nothing is saved there). */
async function levelSettings(db: Db, scope: "platform" | "plan" | "org" | "project", scopeId: string | null): Promise<Record<string, unknown> | null> {
  let q = db.from("quarry_settings").select("settings").eq("scope", scope);
  q = scopeId === null ? q.is("scope_id", null) : q.eq("scope_id", scopeId);
  const { data } = await q.maybeSingle();
  return (data as { settings: Record<string, unknown> } | null)?.settings ?? null;
}

/**
 * The settings a job in this organization and project runs with: platform, then the organization's plan, the organization
 * and the project (each can only narrow the one above, see packages/core/src/quarrySettings.ts). `jobLevel` is the job's own
 * budgets, applied last. Reads with the client it is given: pass the service-role client (the person's own client could not
 * read the platform and plan levels).
 */
export async function loadQuarrySettings(db: Db, orgId: string, projectId: string, jobLevel?: Record<string, unknown> | null): Promise<QuarrySettings> {
  const { data: billing } = await db.from("org_billing").select("plan_id").eq("org_id", orgId).maybeSingle();
  const planId = (billing as { plan_id: string | null } | null)?.plan_id ?? null;
  const levels: SettingsLevel[] = [
    { scope: "platform", settings: await levelSettings(db, "platform", null) },
    ...(planId ? [{ scope: "plan" as const, settings: await levelSettings(db, "plan", planId) }] : []),
    { scope: "org", settings: await levelSettings(db, "org", orgId) },
    { scope: "project", settings: await levelSettings(db, "project", projectId) },
    { scope: "job", settings: jobLevel ?? null },
  ];
  return resolveQuarrySettings(levels);
}
