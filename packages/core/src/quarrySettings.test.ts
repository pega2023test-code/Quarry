import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkLevelSettings, estimatePlan, LEADS_PER_PAGE, QUARRY_DEFAULTS, resolveQuarrySettings, type SettingsLevel } from "./quarrySettings.js";

interface Fixtures {
  defaults: Record<string, unknown>;
  cases: { name: string; levels: SettingsLevel[]; expect: Record<string, unknown>; absent?: string[] }[];
}

const fixtures: Fixtures = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "shared", "quarry-settings-fixtures.json"), "utf8"));

describe("Quarry settings cascade (shared fixtures)", () => {
  it("has the same defaults as the fixture file the Python engine reads", () => {
    expect(QUARRY_DEFAULTS).toEqual(fixtures.defaults);
  });

  it.each(fixtures.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const result = resolveQuarrySettings(c.levels) as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(c.expect)) expect(result[key], key).toEqual(value);
    for (const key of c.absent ?? []) expect(key in result).toBe(false);
  });

  it("does not change the defaults object", () => {
    resolveQuarrySettings([{ scope: "org", settings: { maxPagesPerJob: 1 } }]);
    expect(QUARRY_DEFAULTS.maxPagesPerJob).toBe(100);
  });
});

interface EstimateFixtures {
  leadsPerPage: number;
  cases: { name: string; settings: Record<string, unknown>; input: { pageBudget?: number; targetLeads?: number }; expect: Record<string, number> }[];
}
const estimateFixtures: EstimateFixtures = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "shared", "quarry-estimate-fixtures.json"), "utf8"));

describe("plan estimate (shared fixtures)", () => {
  it("uses the same leads-per-page assumption as the fixture file", () => {
    expect(LEADS_PER_PAGE).toBe(estimateFixtures.leadsPerPage);
  });
  it.each(estimateFixtures.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const settings = { ...QUARRY_DEFAULTS, ...c.settings };
    expect(estimatePlan(settings, c.input)).toEqual(c.expect);
  });
});

describe("checking what a level may save", () => {
  it("accepts valid values and names the problems in plain words", () => {
    const ok = checkLevelSettings("org", { maxPagesPerJob: 50, fetchBackends: ["http"], schedulingAllowed: false, domainAllow: null });
    expect(ok.problems).toEqual([]);
    expect(ok.settings).toEqual({ maxPagesPerJob: 50, fetchBackends: ["http"], schedulingAllowed: false, domainAllow: null });
    const bad = checkLevelSettings("project", { maxPagesPerJob: "lots", qualifiedScoreThreshold: 150, foo: 1, creditsPerQualifiedLead: 0, unitCosts: { pageFetch: 0 }, searchProvider: "" });
    expect(Object.keys(bad.settings)).toEqual([]);
    expect(bad.problems.map((p) => p.key)).toEqual(["maxPagesPerJob", "qualifiedScoreThreshold", "foo", "creditsPerQualifiedLead", "unitCosts", "searchProvider"]);
    expect(bad.problems.find((p) => p.key === "creditsPerQualifiedLead")!.message).toBe("Credits per qualified lead can only be changed by the platform.");
    expect(bad.problems.find((p) => p.key === "maxPagesPerJob")!.message).toBe("Pages per search is not a valid value.");
  });

  it("lets the platform and the plan set pricing", () => {
    for (const scope of ["platform", "plan"] as const) {
      const r = checkLevelSettings(scope, { creditsPerQualifiedLead: 2.5, minCreditsPerJob: 10, unitCosts: { pageFetch: 0.05 }, sourceDomains: { company_leads: ["a.test"] } });
      expect(r.problems).toEqual([]);
    }
    expect(checkLevelSettings("platform", { unitCosts: { mystery: 1 } }).problems).toHaveLength(1);
  });

  it("agrees with the resolver: anything it accepts, the resolver applies", () => {
    for (const c of fixtures.cases) {
      for (const level of c.levels) {
        if (!level.settings) continue;
        const { settings } = checkLevelSettings(level.scope, level.settings);
        // A value the checker rejects must also be one the resolver ignores.
        for (const key of Object.keys(level.settings)) {
          if (key in settings) continue;
          const before = resolveQuarrySettings([]) as unknown as Record<string, unknown>;
          const after = resolveQuarrySettings([{ scope: level.scope, settings: { [key]: level.settings[key] } }]) as unknown as Record<string, unknown>;
          expect(after[key], `${c.name}: ${key}`).toEqual(before[key]);
        }
      }
    }
  });
});
