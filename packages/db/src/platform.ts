import { decryptCredentials, loadMasterKey, rowToEnvelope } from "./vault.js";
import { cache } from "./ttlCache.js";

/** How long a platform setting is reused before it is read again. Changes made in this process show at once. */
const SETTINGS_TTL_MS = 30_000;

/** Drops every cached platform value: call after saving anything in the platform console. */
export function forgetPlatformCache(): void {
  cache.forget("platform:");
}

/**
 * Platform-wide settings, set in the platform console and read by the API and
 * the worker. Everything has a safe default for when nothing has been saved:
 * optional features are OFF, the platform AI key is off,
 * and each customer's allowance on it is small.
 */
/** Switches the platform administrator turned on for one organization, by key. Keys not stored are off. */
export type OrgFeatures = Record<string, boolean>;

export interface PlatformAiSettings {
  /** Whether customers with no AI connection of their own may use the platform's. */
  enabled: boolean;
  provider: "anthropic" | "openai" | "gemini" | "openrouter";
  /** Optional model to use; the provider's default when blank. */
  model: string;
  /** AI calls per customer organization per month on the platform's key. */
  defaultMonthlyCallsPerOrg: number;
}

export interface PlatformEmailSettings {
  /** The name shown beside the fixed platform sending address. */
  fromName: string;
}

export const DEFAULT_PLATFORM_AI: PlatformAiSettings = { enabled: false, provider: "openrouter", model: "", defaultMonthlyCallsPerOrg: 50 };
export const DEFAULT_PLATFORM_EMAIL: PlatformEmailSettings = { fromName: process.env.APP_NAME?.trim() || "Quarry" };

export interface PlatformPaymentSettings {
  /** Whether customers can pay for a plan online. */
  enabled: boolean;
  /** Which Easebuzz environment the merchant keys belong to. */
  env: "test" | "prod";
}
export const DEFAULT_PLATFORM_PAYMENTS: PlatformPaymentSettings = { enabled: false, env: "test" };

export const PLATFORM_AI_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter"] as const;

export function currentPeriod(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

// Loosely typed on purpose: these tables are new and the generated database
// types don't list them, the same way other newer tables are queried.
type Db = { from: (table: string) => any; rpc: (name: string, args?: object) => any };

async function readSetting<T extends object>(db: Db, key: string, defaults: T): Promise<T> {
  return cache.get(`platform:setting:${key}`, SETTINGS_TTL_MS, async () => {
    const { data } = await db.from("platform_settings").select("value").eq("key", key).maybeSingle();
    const value = (data as { value?: Partial<T> } | null)?.value;
    return { ...defaults, ...(value && typeof value === "object" ? value : {}) } as T;
  });
}

/** Optional features switched on for one organization. Everything is off until the platform admin turns it on. */
export async function getOrgFeatures(db: Db, orgId: string): Promise<OrgFeatures> {
  const { data } = await db.from("org_features").select("flags").eq("org_id", orgId).maybeSingle();
  const flags = (data as { flags?: Record<string, unknown> } | null)?.flags ?? {};
  return Object.fromEntries(Object.entries(flags).filter(([, v]) => v === true).map(([k]) => [k, true]));
}
export const getPlatformAiSettings = (db: Db) => readSetting(db, "ai", DEFAULT_PLATFORM_AI);
export const getPlatformPaymentSettings = (db: Db) => readSetting(db, "payments", DEFAULT_PLATFORM_PAYMENTS);
export const getPlatformEmailSettings = (db: Db) => readSetting(db, "email", DEFAULT_PLATFORM_EMAIL);

/** The wording a platform admin has changed for one platform email, if any. */
export async function getEmailOverride(db: Db, key: "invite" | "welcome" | "connection_alert"): Promise<{ subject: string; body: string | null } | null> {
  return cache.get(`platform:email-template:${key}`, SETTINGS_TTL_MS, async () => {
    const { data } = await db.from("platform_email_templates").select("subject, body").eq("key", key).maybeSingle();
    const row = data as { subject: string; body: string | null } | null;
    return row && row.subject ? row : null;
  });
}

/** Replace {{name}} markers; unknown markers are left as they are. */
export function fillPlaceholders(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? values[name] : whole));
}

export interface PlatformAiConnection {
  provider: string;
  credentials: Record<string, string>;
  /** The platform fixed the model; the cost/quality router must not swap it for another one. */
  pinnedModel?: boolean;
}

/** The platform's AI connection when it's switched on and a key is saved. Null otherwise. */
export async function getPlatformAiConnection(db: Db, masterKeyBase64: string | undefined): Promise<PlatformAiConnection | null> {
  return cache.get("platform:ai-connection", SETTINGS_TTL_MS, async () => {
    const settings = await getPlatformAiSettings(db);
    if (!settings.enabled) return null;
    const { data } = await db.from("platform_credentials").select("*").eq("key", "ai").maybeSingle();
    if (!data) return null;
    try {
      const creds = JSON.parse(decryptCredentials(rowToEnvelope(data as never), loadMasterKey(masterKeyBase64))) as Record<string, string>;
      const model = settings.model.trim();
      return { provider: (data as { provider: string }).provider, credentials: model ? { ...creds, model } : creds, ...(model ? { pinnedModel: true } : {}) };
    } catch {
      return null;
    }
  });
}

/** This organization's monthly allowance on the platform's AI key: its own if set, else the default. */
export async function platformAiLimitFor(db: Db, orgId: string, defaultLimit: number): Promise<number> {
  const { data } = await db.from("platform_org_limits").select("ai_monthly_calls").eq("org_id", orgId).maybeSingle();
  const own = (data as { ai_monthly_calls: number | null } | null)?.ai_monthly_calls;
  return typeof own === "number" ? own : defaultLimit;
}

export async function platformAiUsedThisMonth(db: Db, orgId: string): Promise<number> {
  const { data } = await db.from("platform_ai_usage").select("calls").eq("org_id", orgId).eq("period", currentPeriod()).maybeSingle();
  return (data as { calls: number } | null)?.calls ?? 0;
}

/**
 * The platform's AI connection for an organization that has none of its own,
 * counted against that organization's monthly allowance. Null when the
 * platform AI is off, has no key, or the organization has used its allowance.
 * Counted when it's handed out (one per request), so a request that then fails
 * still counts: a cost guard that errs towards the platform's wallet.
 */
export async function usePlatformAiForOrg(db: Db, orgId: string, masterKeyBase64: string | undefined): Promise<PlatformAiConnection | null> {
  const conn = await getPlatformAiConnection(db, masterKeyBase64);
  if (!conn) return null;
  const settings = await getPlatformAiSettings(db);
  const limit = await platformAiLimitFor(db, orgId, settings.defaultMonthlyCallsPerOrg);
  if ((await platformAiUsedThisMonth(db, orgId)) >= limit) return null;
  // Count first and judge the number we got back: several requests arriving together can't all slip under the limit.
  const { data: calls, error } = await db.rpc("bump_platform_ai_usage", { p_org_id: orgId, p_period: currentPeriod() });
  if (error) return null;
  if (typeof calls === "number" && calls > limit) return null;
  return conn;
}

export interface EasebuzzCredentials {
  merchantKey: string;
  salt: string;
}

/** The Easebuzz merchant key and salt saved in the platform console, decrypted. Null when none are saved. */
export async function getEasebuzzCredentials(db: Db, masterKeyBase64: string | undefined): Promise<EasebuzzCredentials | null> {
  return cache.get("platform:easebuzz", SETTINGS_TTL_MS, async () => {
    const { data } = await db.from("platform_credentials").select("*").eq("key", "easebuzz").maybeSingle();
    if (!data) return null;
    try {
      const c = JSON.parse(decryptCredentials(rowToEnvelope(data as never), loadMasterKey(masterKeyBase64))) as Partial<EasebuzzCredentials>;
      return c.merchantKey && c.salt ? { merchantKey: c.merchantKey, salt: c.salt } : null;
    } catch {
      return null;
    }
  });
}
