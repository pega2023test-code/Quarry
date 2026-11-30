/**
 * Minimal chainable stand-in for a supabase-js client, for route tests that
 * run the real Fastify app via buildApp() + .inject() with @app/db's
 * client factories mocked out.
 *
 * Every query is recorded as a QueryOp (table, operation, filters, payload)
 * and resolved by a test-supplied handler, so a test both controls what the
 * "database" returns and can assert on exactly what was asked of it (e.g.
 * that a service-role lookup was scoped by org_id).
 */
export type Filter = [method: string, column: string, value: unknown];

export interface QueryOp {
  table: string;
  op: "select" | "insert" | "update" | "upsert" | "delete";
  filters: Filter[];
  payload?: unknown;
  single: boolean;
  /** The .range(from, to) a query asked for, if any (paging tests). */
  range?: [number, number];
}

export interface MockResult {
  data?: unknown;
  error?: unknown;
  count?: number | null;
}

export type QueryHandler = (op: QueryOp) => MockResult | undefined;
export type RpcHandler = (name: string, args: Record<string, unknown>) => MockResult | undefined;

const FILTER_METHODS = [
  "eq", "neq", "in", "is", "ilike", "like", "gt", "gte", "lt", "lte", "contains", "match", "not", "or", "filter",
] as const;
const PASSTHROUGH_METHODS = ["order", "limit", "returns", "abortSignal", "csv", "throwOnError"] as const;

function makeBuilder(table: string, handler: QueryHandler, log: QueryOp[]) {
  const op: QueryOp = { table, op: "select", filters: [], single: false };
  const resolve = (): MockResult => {
    log.push(op);
    const r = handler(op) ?? {};
    return { data: r.data ?? null, error: r.error ?? null, count: r.count ?? null };
  };
  const builder: Record<string, unknown> = {
    select(_cols?: string) {
      // .insert(...).select() keeps the write op; a bare .select() is a read.
      return builder;
    },
    insert(payload: unknown) {
      op.op = "insert";
      op.payload = payload;
      return builder;
    },
    update(payload: unknown) {
      op.op = "update";
      op.payload = payload;
      return builder;
    },
    upsert(payload: unknown) {
      op.op = "upsert";
      op.payload = payload;
      return builder;
    },
    delete() {
      op.op = "delete";
      return builder;
    },
    maybeSingle() {
      op.single = true;
      return Promise.resolve(resolve());
    },
    single() {
      op.single = true;
      return Promise.resolve(resolve());
    },
    then(onFulfilled: (v: MockResult) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve(resolve()).then(onFulfilled, onRejected);
    },
  };
  for (const m of FILTER_METHODS) {
    builder[m] = (column: string, value?: unknown) => {
      op.filters.push([m, column, value]);
      return builder;
    };
  }
  for (const m of PASSTHROUGH_METHODS) builder[m] = () => builder;
  builder.range = (from: number, to: number) => {
    op.range = [from, to];
    return builder;
  };
  return builder;
}

export interface SupabaseMock {
  from: (table: string) => any;
  rpc: (name: string, args?: Record<string, unknown>) => Promise<MockResult>;
  auth: {
    getUser: (token: string) => Promise<{ data: { user: { id: string; email: string } | null }; error: unknown }>;
    getClaims: (token: string) => Promise<{ data: { claims: { sub: string; email: string; role: string } } | null; error: unknown }>;
    admin: { getUserById: (id: string) => Promise<{ data: { user: { id: string; email: string } | null }; error: unknown }> };
  };
  storage: { from: (bucket: string) => any };
  /** Every query this client resolved, in order. */
  log: QueryOp[];
  rpcLog: { name: string; args: Record<string, unknown> }[];
}

export function createSupabaseMock(opts: {
  query?: QueryHandler;
  rpc?: RpcHandler;
  /** For the admin client's auth.getUser() — token → user, or null for an invalid token. */
  users?: Record<string, { id: string; email: string }>;
} = {}): SupabaseMock {
  const log: QueryOp[] = [];
  const rpcLog: { name: string; args: Record<string, unknown> }[] = [];
  const query = opts.query ?? (() => undefined);
  const rpc = opts.rpc ?? (() => undefined);
  return {
    log,
    rpcLog,
    from: (table: string) => makeBuilder(table, query, log),
    rpc: async (name: string, args: Record<string, unknown> = {}) => {
      rpcLog.push({ name, args });
      const r = rpc(name, args) ?? {};
      return { data: r.data ?? null, error: r.error ?? null, count: null };
    },
    auth: {
      // What requireAuth asks: the token's claims, or an error.
      getClaims: async (token: string) => {
        const user = opts.users?.[token] ?? null;
        return user ? { data: { claims: { sub: user.id, email: user.email, role: "authenticated" } }, error: null } : { data: null, error: { message: "invalid token" } };
      },
      getUser: async (token: string) => {
        const user = opts.users?.[token] ?? null;
        return { data: { user }, error: user ? null : { message: "invalid token" } };
      },
      admin: {
        getUserById: async (id: string) => {
          const user = Object.values(opts.users ?? {}).find((u) => u.id === id) ?? null;
          return { data: { user }, error: user ? null : { message: "not found" } };
        },
      },
    },
    storage: {
      from: () => ({
        upload: async () => ({ data: null, error: null }),
        remove: async () => ({ data: null, error: null }),
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://example.supabase.co/storage/v1/object/public/kb-assets/${path}` } }),
      }),
    },
  };
}

/** Finds the recorded ops against one table (optionally one operation). */
export function opsOn(mock: SupabaseMock, table: string, op?: QueryOp["op"]): QueryOp[] {
  return mock.log.filter((o) => o.table === table && (!op || o.op === op));
}

export function hasFilter(op: QueryOp, method: string, column: string, value?: unknown): boolean {
  return op.filters.some(([m, c, v]) => m === method && c === column && (value === undefined || v === value));
}
