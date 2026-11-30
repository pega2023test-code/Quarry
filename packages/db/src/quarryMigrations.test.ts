/**
 * Runs every migration on a real Postgres (PGlite, Postgres compiled to WASM) with a minimal stand-in for Supabase's
 * `auth` schema and roles, then checks Quarry's access rules and credit functions against it. This is the check that
 * the SQL actually runs and that row-level security does what the policies say.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { beforeAll, describe, expect, it } from "vitest";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");

const STUBS = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, encrypted_password text);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create publication supabase_realtime;
grant usage on schema public, auth to anon, authenticated, service_role;
`;

const U = {
  owner: "00000000-0000-0000-0000-0000000000a1",
  viewer: "00000000-0000-0000-0000-0000000000a2",
  outsider: "00000000-0000-0000-0000-0000000000a3",
  platform: "00000000-0000-0000-0000-0000000000a4",
};
const ORG_A = "10000000-0000-0000-0000-0000000000a1";
const ORG_B = "10000000-0000-0000-0000-0000000000b1";
const PROJ_A = "20000000-0000-0000-0000-0000000000a1";
const PROJ_B = "20000000-0000-0000-0000-0000000000b1";
const BRIEF_A = "30000000-0000-0000-0000-0000000000a1";
const BRIEF_B = "30000000-0000-0000-0000-0000000000b1";
const JOB_A = "40000000-0000-0000-0000-0000000000a1";
const JOB_A2 = "40000000-0000-0000-0000-0000000000a2";
const JOB_B = "40000000-0000-0000-0000-0000000000b1";

let db: PGlite;

/** Run as a signed-in person (RLS applies), then restore. */
async function asUser<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`);
  try {
    return await fn();
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
  }
}
const rows = async (sql: string) => (await db.query(sql)).rows as Record<string, unknown>[];

beforeAll(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(STUBS);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    await db.exec(readFileSync(join(dir, f), "utf8"));
  }
  await db.exec(`grant select, insert, update, delete on all tables in schema public to authenticated, service_role;
                 grant usage, select on all sequences in schema public to authenticated, service_role;`);
  await db.exec(`
    insert into auth.users (id, email) values ('${U.owner}', 'o@x.test'), ('${U.viewer}', 'v@x.test'), ('${U.outsider}', 'x@x.test'), ('${U.platform}', 'p@x.test');
    insert into organizations (id, name) values ('${ORG_A}', 'A'), ('${ORG_B}', 'B');
    insert into memberships (org_id, user_id, role) values ('${ORG_A}', '${U.owner}', 'owner'), ('${ORG_A}', '${U.viewer}', 'viewer'), ('${ORG_B}', '${U.outsider}', 'owner');
    insert into projects (id, org_id, name) values ('${PROJ_A}', '${ORG_A}', 'PA'), ('${PROJ_B}', '${ORG_B}', 'PB');
    insert into platform_admins (user_id) values ('${U.platform}');
    insert into quarry_briefs (id, project_id, text) values ('${BRIEF_A}', '${PROJ_A}', 'a'), ('${BRIEF_B}', '${PROJ_B}', 'b');
    insert into quarry_jobs (id, brief_id, project_id) values ('${JOB_A}', '${BRIEF_A}', '${PROJ_A}'), ('${JOB_A2}', '${BRIEF_A}', '${PROJ_A}'), ('${JOB_B}', '${BRIEF_B}', '${PROJ_B}');
  `);
}, 120_000);

describe("schema", () => {
  it("has row-level security on every quarry table", async () => {
    const r = await rows(`select relname, relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
                          where n.nspname = 'public' and c.relkind = 'r' and relname like 'quarry\\_%'`);
    expect(r.length).toBeGreaterThanOrEqual(13);
    expect(r.filter((x) => !x.relrowsecurity).map((x) => x.relname)).toEqual([]);
  });

  it("puts the job and event tables on the realtime publication", async () => {
    const r = await rows(`select tablename from pg_publication_tables where pubname = 'supabase_realtime'`);
    expect(r.map((x) => x.tablename).sort()).toEqual(["quarry_job_events", "quarry_jobs"]);
  });

  it("copies org_id from the project, whatever the writer sent", async () => {
    const r = await rows(`select org_id from quarry_jobs where id = '${JOB_A}'`);
    expect(r[0]?.org_id).toBe(ORG_A);
    await db.exec(`insert into quarry_job_events (job_id, org_id, project_id, stage, message) values ('${JOB_A}', '${ORG_B}', '${PROJ_B}', 'x', 'forged scope')`);
    const e = await rows(`select org_id, project_id from quarry_job_events where message = 'forged scope'`);
    expect(e[0]).toEqual({ org_id: ORG_A, project_id: PROJ_A });
  });

  it("refuses a job whose brief belongs to another project", async () => {
    await expect(db.exec(`insert into quarry_jobs (brief_id, project_id) values ('${BRIEF_B}', '${PROJ_A}')`)).rejects.toThrow(/brief belongs to another project/);
  });
});

describe("row-level security", () => {
  it("lets a viewer read their project's jobs but not another organization's", async () => {
    const own = await asUser(U.viewer, () => rows(`select id from quarry_jobs`));
    expect(own.map((r) => r.id).sort()).toEqual([JOB_A, JOB_A2]);
    const other = await asUser(U.outsider, () => rows(`select id from quarry_jobs`));
    expect(other.map((r) => r.id)).toEqual([JOB_B]);
  });

  it("lets an owner create a brief but not a viewer, and not in another organization's project", async () => {
    await asUser(U.owner, () => db.exec(`insert into quarry_briefs (project_id, text, created_by) values ('${PROJ_A}', 'mine', '${U.owner}')`));
    await expect(asUser(U.viewer, () => db.exec(`insert into quarry_briefs (project_id, text, created_by) values ('${PROJ_A}', 'v', '${U.viewer}')`))).rejects.toThrow(/row-level security/);
    await expect(asUser(U.owner, () => db.exec(`insert into quarry_briefs (project_id, text, created_by) values ('${PROJ_B}', 'x', '${U.owner}')`))).rejects.toThrow(/row-level security/);
  });

  it("does not let people write jobs, leads or events directly", async () => {
    await expect(asUser(U.owner, () => db.exec(`insert into quarry_jobs (brief_id, project_id) values ('${BRIEF_A}', '${PROJ_A}')`))).rejects.toThrow(/row-level security/);
    await expect(asUser(U.owner, () => db.exec(`insert into quarry_leads (job_id, fingerprint) values ('${JOB_A}', 'f')`))).rejects.toThrow(/row-level security/);
  });

  it("lets people read schedules of their project but not write them directly", async () => {
    await db.exec(`insert into quarry_schedules (project_id, brief_id, plan_snapshot, interval_hours) values ('${PROJ_A}', '${BRIEF_A}', '{}', 24)`);
    expect(await asUser(U.viewer, () => rows(`select 1 from quarry_schedules`))).toHaveLength(1);
    expect(await asUser(U.outsider, () => rows(`select 1 from quarry_schedules`))).toHaveLength(0);
    await expect(asUser(U.owner, () => db.exec(`insert into quarry_schedules (project_id, brief_id, plan_snapshot, interval_hours, created_by) values ('${PROJ_A}', '${BRIEF_A}', '{}', 24, '${U.platform}')`))).rejects.toThrow(/row-level security/);
    await asUser(U.owner, () => db.exec(`update quarry_schedules set active = false`));
    expect((await rows(`select active from quarry_schedules`))[0]?.active).toBe(true); // the update matched no rows
  });

  it("keeps platform and plan settings, and the cost ledger, to platform admins", async () => {
    await db.exec(`insert into quarry_cost_ledger (job_id, kind, units, unit_cost, total) values ('${JOB_A}', 'page_fetch', 1, 0.1, 0.1)`);
    expect(await asUser(U.owner, () => rows(`select 1 from quarry_settings where scope = 'platform'`))).toHaveLength(0);
    expect(await asUser(U.owner, () => rows(`select 1 from quarry_cost_ledger`))).toHaveLength(0);
    expect(await asUser(U.platform, () => rows(`select 1 from quarry_settings where scope = 'platform'`))).toHaveLength(1);
    expect(await asUser(U.platform, () => rows(`select 1 from quarry_cost_ledger`))).toHaveLength(1);
    await expect(asUser(U.owner, () => db.exec(`update quarry_settings set settings = '{"x":1}' where scope = 'platform'`))).resolves.toBeDefined();
    expect((await rows(`select settings from quarry_settings where scope = 'platform'`))[0]?.settings).toEqual({});
  });

  it("lets only admins of the organization change its settings", async () => {
    await asUser(U.owner, () => db.exec(`insert into quarry_settings (scope, scope_id, settings) values ('org', '${ORG_A}', '{"maxPages": 50}')`));
    await expect(asUser(U.viewer, () => db.exec(`insert into quarry_settings (scope, scope_id, settings) values ('org', '${ORG_A}', '{}')`))).rejects.toThrow();
    expect(await asUser(U.viewer, () => rows(`select 1 from quarry_settings where scope = 'org'`))).toHaveLength(1);
    expect(await asUser(U.outsider, () => rows(`select 1 from quarry_settings where scope = 'org'`))).toHaveLength(0);
  });

  it("cannot call the credit functions as a person", async () => {
    await expect(asUser(U.owner, () => rows(`select reserve_quarry_credits('${ORG_A}', '${JOB_A}', 1)`))).rejects.toThrow(/permission denied/);
  });
});

describe("credits", () => {
  const balance = async (org: string) => Number((await rows(`select balance from org_billing where org_id = '${org}'`))[0]?.balance);
  const reserve = async (org: string, job: string, n: number) => String((await rows(`select reserve_quarry_credits('${org}', '${job}', ${n}) as r`))[0]?.r);

  it("reserves once, exactly, and a retry does not charge twice", async () => {
    await db.exec(`update org_billing set balance = 100, held = false, unlimited = false, period_end = now() + interval '7 days' where org_id = '${ORG_A}'`);
    expect(await reserve(ORG_A, JOB_A, 40)).toBe("ok");
    expect(await balance(ORG_A)).toBe(60);
    expect(await reserve(ORG_A, JOB_A, 40)).toBe("ok");
    expect(await balance(ORG_A)).toBe(60);
    expect((await rows(`select credits_reserved from quarry_jobs where id = '${JOB_A}'`))[0]?.credits_reserved).toBe(40);
  });

  it("refuses when the balance is too small, held or expired", async () => {
    expect(await reserve(ORG_A, JOB_A2, 61)).toBe("exhausted");
    expect(await balance(ORG_A)).toBe(60);
    await db.exec(`update org_billing set held = true where org_id = '${ORG_A}'`);
    expect(await reserve(ORG_A, JOB_A2, 1)).toBe("held");
    await db.exec(`update org_billing set held = false, period_end = now() - interval '1 day' where org_id = '${ORG_A}'`);
    expect(await reserve(ORG_A, JOB_A2, 1)).toBe("expired");
    await db.exec(`update org_billing set period_end = now() + interval '7 days' where org_id = '${ORG_A}'`);
  });

  it("will not charge an organization for another organization's job", async () => {
    await expect(reserve(ORG_A, JOB_B, 1)).rejects.toThrow(/does not belong/);
    await expect(reserve(ORG_A, JOB_A2, 0)).rejects.toThrow(/positive/);
  });

  it("settles by refunding what was not used, and only once", async () => {
    expect(Number((await rows(`select settle_quarry_credits('${JOB_A}', 15) as r`))[0]?.r)).toBe(25);
    expect(await balance(ORG_A)).toBe(85);
    expect(Number((await rows(`select settle_quarry_credits('${JOB_A}', 0) as r`))[0]?.r)).toBe(0);
    expect(await balance(ORG_A)).toBe(85);
    expect((await rows(`select credits_used from quarry_jobs where id = '${JOB_A}'`))[0]?.credits_used).toBe(15);
  });

  it("never bills more than was reserved, and gives everything back on a cancelled job", async () => {
    expect(await reserve(ORG_A, JOB_A2, 10)).toBe("ok");
    expect(Number((await rows(`select settle_quarry_credits('${JOB_A2}', 999) as r`))[0]?.r)).toBe(0);
    expect(await balance(ORG_A)).toBe(75);
    expect(Number((await rows(`select settle_quarry_credits('${JOB_B}', 0) as r`))[0]?.r)).toBe(0);
  });

  it("a refunded reservation does not make the next approval free", async () => {
    await db.exec(`update org_billing set balance = 100, held = false, unlimited = false, period_end = now() + interval '7 days' where org_id = '${ORG_A}'`);
    const job = "40000000-0000-0000-0000-0000000000a3";
    await db.exec(`insert into quarry_jobs (id, brief_id, project_id) values ('${job}', '${BRIEF_A}', '${PROJ_A}')`);
    expect(await reserve(ORG_A, job, 30)).toBe("ok");
    expect(await balance(ORG_A)).toBe(70);
    expect(Number((await rows(`select settle_quarry_credits('${job}', 0) as r`))[0]?.r)).toBe(30); // the run could not be queued: all back
    expect(await balance(ORG_A)).toBe(100);
    expect(await reserve(ORG_A, job, 30)).toBe("ok"); // approved again
    expect(await balance(ORG_A)).toBe(70); // and charged again
    expect(await reserve(ORG_A, job, 30)).toBe("ok"); // a retry of the open reservation charges nothing more
    expect(await balance(ORG_A)).toBe(70);
    await db.exec(`update org_billing set balance = 5 where org_id = '${ORG_A}'`);
    expect(Number((await rows(`select settle_quarry_credits('${job}', 10) as r`))[0]?.r)).toBe(20);
    const again = "40000000-0000-0000-0000-0000000000a4";
    await db.exec(`insert into quarry_jobs (id, brief_id, project_id) values ('${again}', '${BRIEF_A}', '${PROJ_A}')`);
    expect(await reserve(ORG_A, again, 999)).toBe("exhausted"); // and a settled job cannot slip past the balance check
    await db.exec(`update org_billing set balance = 100 where org_id = '${ORG_A}'`);
  });

  it("does not move the balance of an unlimited organization", async () => {
    await db.exec(`update org_billing set unlimited = true, balance = 5 where org_id = '${ORG_B}'`);
    expect(await reserve(ORG_B, JOB_B, 50)).toBe("ok");
    expect(await balance(ORG_B)).toBe(5);
    await rows(`select settle_quarry_credits('${JOB_B}', 0)`);
    expect(await balance(ORG_B)).toBe(5);
  });
});
