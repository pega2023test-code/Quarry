import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { QUARRY_DEFAULTS, resolveQuarrySettings, type SettingsLevel } from "./quarrySettings.js";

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
