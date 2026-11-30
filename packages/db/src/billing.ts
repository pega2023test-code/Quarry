/**
 * Plans and message allowances: the shared rules for the API and the worker.
 * The counting itself is done in the database (see migration 0085), in single
 * statements, so two sends at once can never both take the last message and a
 * retried send is never counted twice. These helpers only call it.
 */

import { cache } from "./ttlCache.js";

// The two clients (admin, service) are used loosely elsewhere in this package.
type Db = any;

/** Short, because holds and payments elsewhere (another process) should take effect within seconds. */
const BILLING_TTL_MS = 5_000;

export type QuotaResult = "ok" | "exhausted" | "expired" | "held";
export type SendingBlock = "held" | "expired" | "exhausted";

export interface OrgBilling {
  org_id: string;
  plan_id: string | null;
  balance: number;
  sent_in_period: number;
  period_start: string;
  period_end: string;
  unlimited: boolean;
  held: boolean;
  held_reason: string | null;
  held_at: string | null;
}

export interface BillingPlan {
  id: string;
  key: string;
  name: string;
  is_trial: boolean;
  price_inr: number;
  message_limit: number;
  duration_days: number;
  active: boolean;
  sort: number;
}

/** Why an organization can't send right now, or null when it can. Pure, so the worker and the screens agree. */
export function sendingBlock(b: Pick<OrgBilling, "balance" | "period_end" | "unlimited" | "held">, now: number = Date.now()): SendingBlock | null {
  if (b.held) return "held";
  if (b.unlimited) return null;
  if (new Date(b.period_end).getTime() <= now) return "expired";
  if (b.balance <= 0) return "exhausted";
  return null;
}

export async function getOrgBilling(db: Db, orgId: string): Promise<OrgBilling | null> {
  const { data } = await db.from("org_billing").select("*").eq("org_id", orgId).maybeSingle();
  return (data as OrgBilling | null) ?? null;
}

/** Cheap check before queueing work: false means don't queue anything for this organization. */
export async function canOrgSend(db: Db, orgId: string): Promise<{ ok: true } | { ok: false; reason: SendingBlock }> {
  const b = await cache.get(`org-billing:${orgId}`, BILLING_TTL_MS, () => getOrgBilling(db, orgId));
  if (!b) return { ok: true }; // no billing row yet: never stop a customer over missing bookkeeping
  const reason = sendingBlock(b);
  return reason ? { ok: false, reason } : { ok: true };
}

/**
 * Counts one message against the organization, once. 'ok' means go ahead and send.
 * Anything else means don't send: the caller releases the message and puts the
 * organization's sending on hold. A database error is thrown, never treated as "ok".
 */
export async function reserveMessageQuota(db: Db, orgId: string, messageId: string): Promise<QuotaResult> {
  const { data, error } = await db.rpc("reserve_message_quota", { p_org: orgId, p_message: messageId });
  if (error) throw error;
  return data === "held" ? "held" : data === "expired" ? "expired" : data === "exhausted" ? "exhausted" : "ok";
}

/**
 * Quarry credits. Reserves `amount` credits for a job when its plan is approved. "ok" means they are reserved (asking
 * again for the same job is safe and charges nothing more). Anything else means do not run the job. A database error is
 * thrown, never treated as "ok".
 */
export async function reserveQuarryCredits(db: Db, orgId: string, jobId: string, amount: number): Promise<QuotaResult> {
  const { data, error } = await db.rpc("reserve_quarry_credits", { p_org: orgId, p_job: jobId, p_amount: amount });
  if (error) throw error;
  return data === "held" ? "held" : data === "expired" ? "expired" : data === "exhausted" ? "exhausted" : "ok";
}

/** Ends a job's reservation: bills `used` (never more than was reserved) and returns the number of credits given back. */
export async function settleQuarryCredits(db: Db, jobId: string, used: number): Promise<number> {
  const { data, error } = await db.rpc("settle_quarry_credits", { p_job: jobId, p_used: used });
  if (error) throw error;
  return typeof data === "number" ? data : 0;
}

/** Gives the message back: it was counted but never reached the provider. Never throws (best effort, logged by the caller). */
export async function refundMessageQuota(db: Db, messageId: string): Promise<boolean> {
  const { error } = await db.rpc("refund_message_quota", { p_message: messageId });
  return !error;
}

/** Pauses sending for the organization until it is resumed. Best effort. */
export async function holdOrgSends(db: Db, orgId: string, reason: "expired" | "exhausted"): Promise<void> {
  await db.rpc("hold_org_sends", { p_org: orgId, p_reason: reason });
  cache.forget(`org-billing:${orgId}`);
}

/** Lifts the hold when there is something to send with. */
export async function resumeOrgSends(db: Db, orgId: string): Promise<"ok" | "exhausted" | "expired"> {
  const { data, error } = await db.rpc("resume_org_sends", { p_org: orgId });
  cache.forget(`org-billing:${orgId}`);
  if (error) throw error;
  return data === "expired" ? "expired" : data === "exhausted" ? "exhausted" : "ok";
}

export async function listPlans(db: Db, opts: { includeInactive?: boolean } = {}): Promise<BillingPlan[]> {
  let q = db.from("billing_plans").select("*").order("sort", { ascending: true });
  if (!opts.includeInactive) q = q.eq("active", true);
  const { data } = await q;
  return (data as BillingPlan[] | null) ?? [];
}

