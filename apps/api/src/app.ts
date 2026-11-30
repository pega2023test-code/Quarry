import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import compress from "@fastify/compress";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { getRedis } from "./redis.js";
import { ZodError } from "zod";
import { initSentry, captureException } from "./sentry.js";
import { requireAuth } from "./auth.js";
import { registerErrorEnvelope } from "./errorEnvelope.js";
import { enforceActorLimits } from "./userRateLimit.js";
import { projectRoutes } from "./routes/projects.js";
import { connectionRoutes } from "./routes/connections.js";
import { platformConsoleRoutes } from "./routes/platformConsole.js";
import { platformBillingRoutes } from "./routes/platformBilling.js";
import { billingPublicRoutes, billingRoutes } from "./routes/billing.js";
import { orgRoutes } from "./routes/orgs.js";
import { inviteRoutes, publicInviteRoutes } from "./routes/invites.js";
import { projectAccessRoutes } from "./routes/projectAccess.js";
import { pushRoutes } from "./routes/push.js";
import { engineInternalRoutes } from "./routes/engineInternal.js";
import { quarryRoutes } from "./routes/quarry.js";
import { quarrySettingsRoutes } from "./routes/quarrySettings.js";
import { quarrySchedulesRoutes } from "./routes/quarrySchedules.js";
import { welcomeRoutes } from "./routes/welcome.js";
import { passwordRoutes } from "./routes/password.js";

/**
 * Everything short of actually listening on a port — kept in its own module
 * with zero side effects on import, specifically so tests can build a real
 * app and use Fastify's `.inject()` against it without binding a real
 * socket (server.ts, which does bind one, is never imported by tests).
 *
 * This is also what structurally guarantees the error-handler-registration-
 * order bug fixed earlier can't quietly regress: setErrorHandler is the
 * first thing this function does, before any app.register() call, and
 * app.test.ts asserts on the actual behavior that ordering produces (see
 * its comment) — not just a comment telling the next person not to move it.
 */
function trustProxyHops(): number {
  const raw = process.env.TRUST_PROXY_HOPS;
  if (raw !== undefined && raw !== "") {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  }
  return process.env.NODE_ENV === "production" ? 1 : 0;
}

/** Trust exactly `hops` proxies counted from the right of X-Forwarded-For. */
function trustProxyFn(): false | ((address: string, hop: number) => boolean) {
  const hops = trustProxyHops();
  return hops > 0 ? (_address, hop) => hop < hops : false;
}

export async function buildApp(): Promise<FastifyInstance> {
  initSentry();

  const app = Fastify({
    // req.ip must be the visitor, not Render's load balancer, or every per-IP
    // limit becomes one bucket shared by all visitors. Render appends to
    // X-Forwarded-For without clearing what the client sent, so only trust a
    // fixed number of hops from the right: 1 = the address Render's proxy saw
    // connecting, which a client can't fake. Raise TRUST_PROXY_HOPS only if
    // another proxy (e.g. Cloudflare) is confirmed in front; see the
    // "client ip" log line below. 0 = trust nothing (local dev).
    trustProxy: trustProxyFn(),
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" },
    },
  });

  // Must be registered before any routes — Fastify binds each route to
  // whatever error-handling chain exists at the moment that route is
  // registered, not dynamically at request time. Setting this after
  // app.register(...) meant every single route in the app kept resolving to
  // Fastify's own default error handler, which is why a ZodError (or any
  // other thrown error) was always coming back as a raw
  // {statusCode,error:"Internal Server Error",message} instead of our
  // {error,message} shape — confirmed live via a diagnostic marker log that
  // never fired when this handler lived after route registration.
  app.setErrorHandler((err: FastifyError | ZodError, req, reply) => {
    // Structured, not just the raw err object — source/route/statusCode are
    // what make a pino log line actually searchable, same reasoning as
    // apps/web/src/lib/logger.ts's logError() on the frontend side.
    req.log.error({ err, source: "api", route: `${req.method} ${req.url}` });
    // timestamp/requestId are additive to every response body below — kept
    // out of the existing error/message/issues shape every apps/web page
    // already depends on, so nothing currently reading a response breaks.
    const timestamp = new Date().toISOString();
    const requestId = req.id;
    // Fastify's own schema validation (ajv) sets err.validation; every route
    // that instead does `someSchema.parse(req.body)` throws a plain
    // ZodError, which has no statusCode — without this check it fell
    // through to the 500/Sentry branch below, paging on ordinary bad input
    // (e.g. a client PATCHing an out-of-range number) instead of just
    // rejecting it with a 400.
    if (err instanceof ZodError) {
      // err.message defaults to JSON.stringify(err.issues) — unreadable raw
      // JSON dumped straight into a toast/banner. Reduce to a short human
      // message, plus structured `issues` so a form can show it per-field.
      const issues = err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      const message = issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
      return reply.code(400).send({ error: "validation_error", message, issues, timestamp, requestId });
    }
    if (err.validation) {
      return reply.code(400).send({ error: "validation_error", message: err.message, timestamp, requestId });
    }
    // Only unexpected (5xx) errors go to Sentry — a bad request isn't a bug to page anyone about.
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      captureException(err);
      // Detail stays in the server log (above) and Sentry; the client gets a
      // generic message — raw errors can leak SQL, hostnames or stack info.
      // `details` (the real cause) is for developers only: never sent from production.
      const details = process.env.NODE_ENV === "production" ? undefined : err.message;
      return reply.code(status).send({ error: "internal_error", message: "Something went wrong. Please try again.", details, timestamp, requestId });
    }
    return reply.code(status).send({ error: status === 429 ? "rate_limited" : "internal_error", message: err.message, timestamp, requestId });
  });

  // Every failed response gets the same fields (status, errorCode, timestamp, requestId).
  registerErrorEnvelope(app);

  // Big JSON lists (leads, templates, activity) shrink to a fraction on the wire. Registered after the error envelope,
  // which needs to see the plain text body first.
  await app.register(compress, { threshold: 1024, encodings: ["br", "gzip"] });

  // The engine's internal routes. Registered BEFORE the CORS plugin on purpose: a plugin only covers routes registered after
  // it, so these never answer a browser's cross-origin request (they are for the engine, not for a web page).
  await app.register(engineInternalRoutes);

  // Keeps the raw request body on req.rawBody (needed to verify signed callbacks) and accepts form-encoded bodies
  // (the payment gateway's callback format).
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as unknown as { rawBody: string }).rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      const bad = err as Error & { statusCode?: number };
      bad.statusCode = 400;
      done(bad, undefined);
    }
  });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (req, body, done) => {
    (req as unknown as { rawBody: string }).rawBody = body as string;
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });
  // AWS SNS (SES's bounce/complaint/delivery notifications) POSTs its JSON
  // body with Content-Type: text/plain, not application/json — a well-known
  // AWS quirk, not a bug on the sending side.
  app.addContentTypeParser("text/plain", { parseAs: "string" }, (req, body, done) => {
    (req as unknown as { rawBody: string }).rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const allowedOrigins = (process.env.CORS_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  await app.register(cors, { origin: allowedOrigins });

  // Security headers. The API serves JSON plus two tiny HTML pages
  // (unsubscribe), so a strict CSP costs nothing; the inline style attributes
  // on those pages are allowed explicitly. crossOriginResourcePolicy is
  // relaxed so the open-tracking pixel still loads inside mail clients.
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        styleSrc: ["'unsafe-inline'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });

  // Global per-caller limit (P2 #15). Keyed by the bearer token's hash when
  // present (one user behind a shared NAT isn't throttled by their
  // neighbours), else by IP. Redis-backed when available so the limit holds
  // across restarts/instances; fails open on a Redis error. Provider
  // webhooks are exempt (Meta/Twilio legitimately burst), as are the
  // signed open/click tracking routes (mail providers' image proxies fetch
  // pixels for many recipients from a handful of shared IPs). The public
  // intake route keeps its own stricter limiter.
  await app.register(rateLimit, {
    global: true,
    // Per IP, so it must cover a whole office behind one address; each
    // signed-in user also gets their own 300/min after auth (below).
    max: 1000,
    timeWindow: "1 minute",
    redis: process.env.REDIS_URL ? getRedis() : undefined,
    nameSpace: "rl:global:",
    skipOnError: true,
    allowList: (req) => req.url === "/health",
    // By IP only. A token isn't verified until requireAuth runs, so keying on
    // the Authorization header let anyone get a fresh bucket per junk header.
    // Signed-in users get their own per-user limit after auth (below).
    keyGenerator: (req) => "ip:" + req.ip,
  });

  // Once per process: how many X-Forwarded-For entries arrive and whether a
  // CDN client-IP header is present, so TRUST_PROXY_HOPS can be confirmed
  // from the Render logs. Counts and flags only, no addresses.
  let ipDiagnosticsLeft = 3;
  app.addHook("onRequest", async (req) => {
    if (ipDiagnosticsLeft <= 0 || req.url === "/health") return;
    ipDiagnosticsLeft -= 1;
    const xff = req.headers["x-forwarded-for"];
    const entries = typeof xff === "string" ? xff.split(",").filter((s) => s.trim()).length : 0;
    req.log.info(
      { xffEntries: entries, trustProxyHops: trustProxyHops(), cfConnectingIp: !!req.headers["cf-connecting-ip"], trueClientIp: !!req.headers["true-client-ip"] },
      "client ip diagnostics"
    );
  });

  app.get("/health", async () => ({ ok: true }));

  // Public routes (no sign-in): payment gateway callbacks and invite previews.
  await app.register(billingPublicRoutes);
  await app.register(publicInviteRoutes);

  await app.register(
    async (api) => {
      api.addHook("preHandler", requireAuth);
      // Per signed-in user, after the token is verified (the global limit
      // above is per IP, which an office of several users shares).
      api.addHook("preHandler", async (req, reply) => {
        if (!req.userId) return;
        if (!(await enforceActorLimits(req, reply, [{ action: "api", actor: `user:${req.userId}`, max: 300, windowSeconds: 60 }]))) return reply;
      });
      await api.register(projectRoutes);
      await api.register(connectionRoutes);
      await api.register(platformConsoleRoutes);
      await api.register(platformBillingRoutes);
      await api.register(billingRoutes);
      await api.register(orgRoutes);
      await api.register(inviteRoutes);
      await api.register(projectAccessRoutes);
      await api.register(pushRoutes);
      await api.register(quarryRoutes);
      await api.register(quarrySettingsRoutes);
      await api.register(quarrySchedulesRoutes);
      await api.register(welcomeRoutes);
      await api.register(passwordRoutes);
    },
    { prefix: "/v1" }
  );

  process.on("unhandledRejection", (err) => {
    captureException(err);
    app.log.error(err, "unhandled rejection");
  });

  return app;
}
