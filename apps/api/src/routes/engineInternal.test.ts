import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createSupabaseMock, type QueryOp, type SupabaseMock } from "../test/supabaseMock.js";
import { resetActorLimitsForTests } from "../userRateLimit.js";

const h = vi.hoisted(() => ({
  admin: null as unknown as SupabaseMock,
  job: { id: "j", org_id: "org-1", project_id: "p1", status: "running" } as Record<string, unknown> | null,
  own: [] as { provider: string; credentials: Record<string, string> }[],
  platformAi: null as null | { provider: string; credentials: Record<string, string> },
  platformUses: 0,
  connections: [] as object[],
  platformCredential: null as object | null,
  settingsRows: {} as Record<string, unknown>,
  decrypt: (_row: object) => ({ apiKey: "k" }) as Record<string, string> | null,
}));

vi.mock("@app/db", async (orig) => ({
  ...(await orig<typeof import("@app/db")>()),
  createAdminClient: () => h.admin,
  getPlatformAiConnection: async () => h.platformAi,
  usePlatformAiForOrg: async () => {
    h.platformUses += 1;
    return h.platformAi;
  },
  decryptCredentials: (row: object) => JSON.stringify(h.decrypt(row) ?? (() => { throw new Error("bad"); })()),
  loadMasterKey: () => Buffer.alloc(32),
  rowToEnvelope: (row: object) => row,
}));
vi.mock("../aiRouter.js", () => ({
  estimateTokens: () => ({ prompt: 1, completion: 1 }),
  getAiConnections: async () => h.own,
  selectProviderAndModel: async (_db: unknown, c: { provider: string; credentials: Record<string, string> }[], task: string) => ({
    provider: c[0]!.provider,
    credentials: { ...c[0]!.credentials, model: `${task}-model` },
  }),
}));
vi.mock("../platformEmail.js", () => ({ sendPlatformEmail: async () => undefined }));
const { buildApp } = await import("../app.js");
const { resetEngineCredentialStateForTests, tokensMatch } = await import("./engineInternal.js");

const J = "11111111-1111-4111-8111-111111111111";
const TOKEN = "engine-secret-token-123";
const call = (payload: unknown, token: string | null = TOKEN, extra: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: "/internal/v1/engine/credentials", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra }, payload: payload as object });

let app: FastifyInstance;
beforeEach(async () => {
  resetActorLimitsForTests();
  resetEngineCredentialStateForTests();
  process.env.ENGINE_INTERNAL_TOKEN = TOKEN;
  h.job = { id: J, org_id: "org-1", project_id: "p1", status: "running" };
  h.own = [];
  h.platformAi = null;
  h.platformUses = 0;
  h.connections = [];
  h.platformCredential = null;
  h.settingsRows = {};
  h.decrypt = () => ({ apiKey: "k" });
  h.admin = createSupabaseMock({
    query: (op: QueryOp) => {
      if (op.table === "quarry_jobs") return { data: h.job };
      if (op.table === "provider_connections") return { data: h.connections };
      if (op.table === "platform_credentials") return { data: h.platformCredential };
      if (op.table === "quarry_settings") return { data: h.settingsRows[String(op.filters.find((f) => f[1] === "scope")?.[2])] ?? null };
      return undefined;
    },
  });
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
  delete process.env.ENGINE_INTERNAL_TOKEN;
});

describe("POST /internal/v1/engine/credentials: who may ask", () => {
  it("compares tokens without leaking their length or content", () => {
    expect(tokensMatch(TOKEN, TOKEN)).toBe(true);
    expect(tokensMatch(TOKEN + "x", TOKEN)).toBe(false);
    expect(tokensMatch("", "")).toBe(false);
    expect(tokensMatch("a", TOKEN)).toBe(false);
  });

  it("refuses a missing, wrong or malformed token before touching the database", async () => {
    for (const token of [null, "nope", "", TOKEN.slice(0, -1)]) {
      const res = await call({ job_id: J, kind: "llm" }, token);
      expect(res.statusCode).toBe(401);
    }
    expect((await app.inject({ method: "POST", url: "/internal/v1/engine/credentials", headers: { authorization: TOKEN }, payload: { job_id: J, kind: "llm" } })).statusCode).toBe(401);
    expect(h.admin.log).toHaveLength(0);
  });

  it("is off entirely when no token is configured", async () => {
    delete process.env.ENGINE_INTERNAL_TOKEN;
    expect((await call({ job_id: J, kind: "llm" }, "")).statusCode).toBe(503);
  });

  it("a user's own sign-in token does not work here", async () => {
    expect((await call({ job_id: J, kind: "llm" }, "some-user-jwt")).statusCode).toBe(401);
  });

  it("never answers a browser's cross-origin request", async () => {
    const res = await call({ job_id: J, kind: "llm" }, TOKEN, { origin: "https://evil.example" });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await app.inject({ method: "OPTIONS", url: "/internal/v1/engine/credentials", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("is rate-limited per job", async () => {
    h.own = [{ provider: "anthropic", credentials: { apiKey: "sk" } }];
    let last = 200;
    for (let i = 0; i < 61; i++) last = (await call({ job_id: J, kind: "llm" })).statusCode;
    expect(last).toBe(429);
  });

  it("validates the request", async () => {
    expect((await call({ job_id: "not-a-uuid", kind: "llm" })).statusCode).toBe(400);
    expect((await call({ job_id: J, kind: "everything" })).statusCode).toBe(400);
    expect((await call({ job_id: J, kind: "enrichment:../../etc" })).statusCode).toBe(400);
  });
});

describe("which job may get keys", () => {
  it("only a job that is working", async () => {
    for (const status of ["completed", "failed", "cancelled", "draft", "awaiting_approval", "queued"]) {
      h.job = { id: J, org_id: "org-1", project_id: "p1", status };
      expect((await call({ job_id: J, kind: "llm" })).statusCode, status).toBe(409);
    }
    h.own = [{ provider: "anthropic", credentials: { apiKey: "sk" } }];
    for (const status of ["understanding", "planning", "running"]) {
      h.job = { id: J, org_id: "org-1", project_id: "p1", status };
      expect((await call({ job_id: J, kind: "llm" })).statusCode, status).toBe(200);
    }
  });

  it("is a 404 for a job that does not exist", async () => {
    h.job = null;
    expect((await call({ job_id: J, kind: "llm" })).statusCode).toBe(404);
  });

  it("looks the organization up from the job, so the caller cannot name one", async () => {
    h.own = [{ provider: "anthropic", credentials: { apiKey: "sk" } }];
    await call({ job_id: J, kind: "llm", org_id: "other-org", orgId: "other-org" });
    const orgFilters = h.admin.log.flatMap((op) => op.filters).filter((f) => f[1] === "org_id").map((f) => f[2]);
    expect(orgFilters.every((v) => v === "org-1")).toBe(true);
  });
});

describe("llm", () => {
  it("returns the organization's own key first, with the model for the role", async () => {
    h.own = [{ provider: "anthropic", credentials: { apiKey: "sk-own", extra: "x" } }];
    h.platformAi = { provider: "openai", credentials: { apiKey: "sk-platform" } };
    const res = await call({ job_id: J, kind: "llm", role: "fast" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ provider: "anthropic", source: "org", credentials: { apiKey: "sk-own" }, model: "quarry_fast-model" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(h.platformUses).toBe(0);
    expect((await call({ job_id: J, kind: "llm", role: "strong" })).json().model).toBe("quarry_strong-model");
  });

  it("falls back to the platform key within the allowance, counting the job once however many roles it asks for", async () => {
    h.platformAi = { provider: "openrouter", credentials: { apiKey: "sk-platform" } };
    const a = await call({ job_id: J, kind: "llm", role: "strong" });
    const b = await call({ job_id: J, kind: "llm", role: "fast" });
    expect(a.json()).toMatchObject({ source: "platform", provider: "openrouter" });
    expect(b.statusCode).toBe(200);
    expect(h.platformUses).toBe(1);
  });

  it("says plainly when there is nothing to use (no own key, platform off or allowance used up)", async () => {
    const res = await call({ job_id: J, kind: "llm" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: "no_credential" });
  });
});

describe("search, apify and enrichment", () => {
  it("uses the organization's own connection, else the platform's key", async () => {
    h.connections = [{ id: "c1" }];
    h.decrypt = () => ({ apiKey: "org-serper" });
    expect((await call({ job_id: J, kind: "search" })).json()).toEqual({ provider: "serper", source: "org", credentials: { apiKey: "org-serper" } });

    h.connections = [];
    h.platformCredential = { key: "quarry_search_serper" };
    h.decrypt = () => ({ apiKey: "platform-serper" });
    expect((await call({ job_id: J, kind: "search" })).json()).toMatchObject({ source: "platform", credentials: { apiKey: "platform-serper" } });
    const keys = h.admin.log.filter((o) => o.table === "platform_credentials").flatMap((o) => o.filters).filter((f) => f[1] === "key").map((f) => f[2]);
    expect(keys).toContain("quarry_search_serper");
  });

  it("honours the provider the settings choose, or the one asked for", async () => {
    h.settingsRows = { platform: { settings: { searchProvider: "brave" } } };
    h.connections = [{ id: "c1" }];
    expect((await call({ job_id: J, kind: "search" })).json().provider).toBe("brave");
    expect((await call({ job_id: J, kind: "search", provider: "serper" })).json().provider).toBe("serper");
  });

  it("refuses Apify when the plan does not enable it, even with a key on file", async () => {
    h.connections = [{ id: "c1" }];
    const res = await call({ job_id: J, kind: "apify" });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toMatch(/not enabled/);
  });

  it("gives Apify when the platform enabled it for the plan", async () => {
    h.settingsRows = { platform: { settings: { fetchBackends: ["http", "browser", "apify"] } } };
    h.connections = [{ id: "c1" }];
    expect((await call({ job_id: J, kind: "apify" })).json()).toMatchObject({ provider: "apify", source: "org" });
  });

  it("finds an enrichment provider by name, scoped to the organization", async () => {
    h.connections = [{ id: "c1" }];
    expect((await call({ job_id: J, kind: "enrichment:apollo" })).json().provider).toBe("apollo");
    const ops = h.admin.log.filter((o) => o.table === "provider_connections");
    expect(ops[0]!.filters).toEqual(expect.arrayContaining([["eq", "org_id", "org-1"], ["eq", "kind", "enrichment"], ["eq", "provider", "apollo"]]));
  });

  it("is a 404 when nothing is connected, and skips a connection that cannot be decrypted", async () => {
    h.connections = [{ id: "c1" }];
    h.decrypt = () => null;
    expect((await call({ job_id: J, kind: "search" })).statusCode).toBe(404);
  });
});

describe("secrets stay out of logs and errors", () => {
  it("does not put a key in the request log", async () => {
    h.own = [{ provider: "anthropic", credentials: { apiKey: "sk-super-secret" } }];
    const res = await call({ job_id: J, kind: "llm" });
    expect(res.statusCode).toBe(200);
    for (const op of h.admin.log) expect(JSON.stringify(op)).not.toContain("sk-super-secret");
  });
});
