/**
 * Quarry's settings cascade: platform → plan → org → project → job.
 *
 * The platform level sets values freely (they replace the built-in defaults). Every level below can only NARROW a limit
 * (a project cannot exceed its plan's page cap), switch a permission off, or pick among what the level above allows.
 * Pricing keys are the operator's: only the platform and the plan may set them.
 *
 * The same rules are implemented in Python (apps/engine/quarry_engine/settings.py). Both are tested against
 * shared/quarry-settings-fixtures.json, so they cannot drift.
 */

export const SETTINGS_SCOPES = ["platform", "plan", "org", "project", "job"] as const;
export type SettingsScope = (typeof SETTINGS_SCOPES)[number];

export interface UnitCosts {
  pageFetch: number;
  browserFetch: number;
  searchCall: number;
  apifyCall: number;
  enrichmentCall: number;
  llmInputPer1k: number;
  llmOutputPer1k: number;
}

export interface QuarrySettings {
  maxPagesPerJob: number;
  maxConcurrentJobs: number;
  maxLeadsPerJob: number;
  maxJobMinutes: number;
  enabledUseCases: string[];
  fetchBackends: string[];
  searchProvider: string;
  modelStrong: string;
  modelFast: string;
  creditsPerQualifiedLead: number;
  minCreditsPerJob: number;
  unitCosts: UnitCosts;
  qualifiedScoreThreshold: number;
  freshnessCutoffDays: number;
  defaultGeography: string;
  /** null = no restriction; [] = nothing allowed. */
  domainAllow: string[] | null;
  domainDeny: string[];
  retentionDays: number;
  schedulingAllowed: boolean;
  webhookExportAllowed: boolean;
  researchContextEnabled: boolean;
  /** Directories and portals worth searching for each kind of search, by use case (for example tender portals). Set by the platform and the plan. */
  sourceDomains: Record<string, string[]>;
}

export const QUARRY_DEFAULTS: QuarrySettings = {
  maxPagesPerJob: 100,
  maxConcurrentJobs: 2,
  maxLeadsPerJob: 100,
  maxJobMinutes: 30,
  enabledUseCases: ["company_leads", "decision_makers", "buyer_requirements", "general_research"],
  fetchBackends: ["http", "browser"],
  searchProvider: "serper",
  modelStrong: "auto",
  modelFast: "auto",
  creditsPerQualifiedLead: 1,
  minCreditsPerJob: 5,
  unitCosts: { pageFetch: 0.02, browserFetch: 0.1, searchCall: 0.2, apifyCall: 1.0, enrichmentCall: 1.0, llmInputPer1k: 0.02, llmOutputPer1k: 0.08 },
  qualifiedScoreThreshold: 60,
  freshnessCutoffDays: 365,
  defaultGeography: "India",
  domainAllow: null,
  domainDeny: [],
  retentionDays: 90,
  schedulingAllowed: true,
  webhookExportAllowed: true,
  researchContextEnabled: false,
  sourceDomains: {},
};

type Rule =
  | { rule: "min"; type: "int"; max?: number }
  | { rule: "max"; type: "int"; max: number }
  | { rule: "and" }
  | { rule: "intersect" }
  | { rule: "union" }
  | { rule: "pref" }
  | { rule: "locked-number" }
  | { rule: "locked-costs" }
  | { rule: "locked-lists" };

const RULES: Record<keyof QuarrySettings, Rule> = {
  maxPagesPerJob: { rule: "min", type: "int" },
  maxConcurrentJobs: { rule: "min", type: "int" },
  maxLeadsPerJob: { rule: "min", type: "int" },
  maxJobMinutes: { rule: "min", type: "int" },
  enabledUseCases: { rule: "intersect" },
  fetchBackends: { rule: "intersect" },
  searchProvider: { rule: "pref" },
  modelStrong: { rule: "pref" },
  modelFast: { rule: "pref" },
  creditsPerQualifiedLead: { rule: "locked-number" },
  minCreditsPerJob: { rule: "locked-number" },
  unitCosts: { rule: "locked-costs" },
  qualifiedScoreThreshold: { rule: "max", type: "int", max: 100 },
  freshnessCutoffDays: { rule: "min", type: "int" },
  defaultGeography: { rule: "pref" },
  domainAllow: { rule: "intersect" },
  domainDeny: { rule: "union" },
  retentionDays: { rule: "min", type: "int" },
  schedulingAllowed: { rule: "and" },
  webhookExportAllowed: { rule: "and" },
  researchContextEnabled: { rule: "and" },
  sourceDomains: { rule: "locked-lists" },
};

export interface SettingsLevel {
  scope: SettingsScope;
  settings: Record<string, unknown> | null | undefined;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isNonNegNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Applies one level on top of the settings so far. Values that are not valid for their key are ignored. */
function applyLevel(cur: Record<string, unknown>, level: SettingsLevel): void {
  const incoming = level.settings;
  if (!incoming || typeof incoming !== "object") return;
  const top = level.scope === "platform";
  const mayPrice = level.scope === "platform" || level.scope === "plan";

  for (const key of Object.keys(RULES) as (keyof QuarrySettings)[]) {
    if (!(key in incoming)) continue;
    const v = (incoming as Record<string, unknown>)[key];
    const r = RULES[key];
    const before = cur[key];

    switch (r.rule) {
      case "min":
      case "max": {
        if (!isInt(v) || (r.max !== undefined && v > r.max)) break;
        if (top) cur[key] = v;
        else cur[key] = r.rule === "min" ? Math.min(before as number, v) : Math.max(before as number, v);
        break;
      }
      case "and": {
        if (typeof v !== "boolean") break;
        cur[key] = top ? v : (before as boolean) && v;
        break;
      }
      case "intersect": {
        if (!isStrList(v) && !(v === null && key === "domainAllow")) break;
        if (v === null) {
          if (top) cur[key] = null;
          break;
        }
        if (top || before === null) cur[key] = [...v];
        else cur[key] = (before as string[]).filter((x) => v.includes(x));
        break;
      }
      case "union": {
        if (!isStrList(v)) break;
        cur[key] = top ? [...v] : [...new Set([...(before as string[]), ...v])];
        break;
      }
      case "pref": {
        if (isStr(v)) cur[key] = v;
        break;
      }
      case "locked-number": {
        if (mayPrice && isNonNegNumber(v)) cur[key] = v;
        break;
      }
      case "locked-lists": {
        if (!mayPrice || !v || typeof v !== "object" || Array.isArray(v)) break;
        const next = { ...(before as Record<string, string[]>) };
        for (const [k, list] of Object.entries(v as Record<string, unknown>)) if (isStrList(list)) next[k] = [...list];
        cur[key] = next;
        break;
      }
      case "locked-costs": {
        if (!mayPrice || !v || typeof v !== "object" || Array.isArray(v)) break;
        const next = { ...(before as Record<string, number>) };
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (k in next && isNonNegNumber(val)) next[k] = val;
        }
        cur[key] = next;
        break;
      }
    }
  }
}

/** The settings a job runs with, from the levels that exist (any order; they are applied platform → job). */
export function resolveQuarrySettings(levels: SettingsLevel[]): QuarrySettings {
  const cur = structuredClone(QUARRY_DEFAULTS) as unknown as Record<string, unknown>;
  const ordered = [...levels].sort((a, b) => SETTINGS_SCOPES.indexOf(a.scope) - SETTINGS_SCOPES.indexOf(b.scope));
  for (const level of ordered) applyLevel(cur, level);
  return cur as unknown as QuarrySettings;
}

/** About 3 leads for every 10 pages fetched: a planning assumption, shown to the person as an estimate, never a promise. */
export const LEADS_PER_PAGE = 0.3;

export interface PlanEstimate {
  pages: number;
  targetLeads: number;
  expectedLeads: number;
  /** The most the job can cost (every target lead qualifying, never below the per-job minimum). Unused credits are refunded. */
  estimatedCredits: number;
}

/** What a plan starts with when nothing else is asked: a small first run. The limits in settings still cap anything bigger. Mirrored in estimate.py. */
export const DEFAULT_PAGE_BUDGET = 10;
export const DEFAULT_TARGET_LEADS = 5;

/** Page budget, lead target and credits for a plan, cut to the limits in `settings`. Mirrored in apps/engine/quarry_engine/estimate.py. */
export function estimatePlan(settings: Pick<QuarrySettings, "maxPagesPerJob" | "maxLeadsPerJob" | "creditsPerQualifiedLead" | "minCreditsPerJob">, input: { pageBudget?: number | null; targetLeads?: number | null }): PlanEstimate {
  const pages = Math.max(1, Math.min(input.pageBudget ?? DEFAULT_PAGE_BUDGET, settings.maxPagesPerJob));
  const targetLeads = Math.max(1, Math.min(input.targetLeads ?? DEFAULT_TARGET_LEADS, settings.maxLeadsPerJob));
  const expectedLeads = Math.min(targetLeads, Math.floor(pages * LEADS_PER_PAGE));
  const estimatedCredits = Math.max(settings.minCreditsPerJob, Math.ceil(targetLeads * settings.creditsPerQualifiedLead));
  return { pages, targetLeads, expectedLeads, estimatedCredits };
}

/** Plain names for the settings, for forms and error messages. */
export const SETTING_LABELS: Record<keyof QuarrySettings, string> = {
  maxPagesPerJob: "Pages per search",
  maxConcurrentJobs: "Searches running at once",
  maxLeadsPerJob: "Leads per search",
  maxJobMinutes: "Minutes per search",
  enabledUseCases: "Kinds of search allowed",
  fetchBackends: "Ways of reading pages",
  searchProvider: "Search provider",
  modelStrong: "Model for understanding and planning",
  modelFast: "Model for reading pages",
  creditsPerQualifiedLead: "Credits per qualified lead",
  minCreditsPerJob: "Minimum credits per search",
  unitCosts: "Unit costs",
  qualifiedScoreThreshold: "Score a lead needs to count as a fit",
  freshnessCutoffDays: "Days before a dated item is too old",
  defaultGeography: "Default country",
  domainAllow: "Only these websites",
  domainDeny: "Never these websites",
  retentionDays: "Days results are kept",
  schedulingAllowed: "Scheduled searches",
  webhookExportAllowed: "Sending results to a web address",
  researchContextEnabled: "Market research while profiling",
  sourceDomains: "Directories and portals to search",
};

export interface SettingsProblem {
  key: string;
  message: string;
}

function validFor(rule: Rule, key: string, v: unknown): boolean {
  switch (rule.rule) {
    case "min":
    case "max":
      return isInt(v) && (rule.max === undefined || v <= rule.max);
    case "and":
      return typeof v === "boolean";
    case "intersect":
      return isStrList(v) || (v === null && key === "domainAllow");
    case "union":
      return isStrList(v);
    case "pref":
      return isStr(v);
    case "locked-number":
      return isNonNegNumber(v);
    case "locked-costs":
      return !!v && typeof v === "object" && !Array.isArray(v) && Object.entries(v as Record<string, unknown>).every(([k, x]) => k in QUARRY_DEFAULTS.unitCosts && isNonNegNumber(x));
    case "locked-lists":
      return !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v as Record<string, unknown>).every(isStrList);
  }
}

/**
 * What a level may save: known settings only, of the right kind, and no pricing outside the platform and the plan. Problems are
 * in plain words for the person who typed them. (Values that merely cannot widen what the level above allows are accepted:
 * resolving the cascade cuts them back, and the form shows the limit.)
 */
export function checkLevelSettings(scope: SettingsScope, input: Record<string, unknown>): { settings: Record<string, unknown>; problems: SettingsProblem[] } {
  const settings: Record<string, unknown> = {};
  const problems: SettingsProblem[] = [];
  for (const [key, value] of Object.entries(input)) {
    const rule = RULES[key as keyof QuarrySettings];
    if (!rule) {
      problems.push({ key, message: `"${key}" is not a setting.` });
      continue;
    }
    const label = SETTING_LABELS[key as keyof QuarrySettings];
    if ((rule.rule === "locked-number" || rule.rule === "locked-costs" || rule.rule === "locked-lists") && scope !== "platform" && scope !== "plan") {
      problems.push({ key, message: `${label} can only be changed by the platform.` });
      continue;
    }
    if (!validFor(rule, key, value)) {
      problems.push({ key, message: `${label} is not a valid value.` });
      continue;
    }
    settings[key] = value;
  }
  return { settings, problems };
}
