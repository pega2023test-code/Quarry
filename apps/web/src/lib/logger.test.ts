import { afterEach, describe, expect, it, vi } from "vitest";
import { buildErrorRecord, logError, messageOf, sanitize } from "./logger";

afterEach(() => vi.restoreAllMocks());

describe("sanitize", () => {
  it("redacts sensitive keys at any depth, in any case", () => {
    const out = sanitize({ name: "A", Password: "x", nested: { apiKey: "k", list: [{ Authorization: "Bearer t" }] }, session_id: "s" }) as Record<string, unknown>;
    expect(out).toEqual({ name: "A", Password: "[redacted]", nested: { apiKey: "[redacted]", list: [{ Authorization: "[redacted]" }] }, session_id: "[redacted]" });
  });

  it("shortens long text, caps lists and survives cycles", () => {
    expect(String(sanitize("x".repeat(600)))).toMatch(/…\[600 chars\]$/);
    expect((sanitize(Array.from({ length: 50 }, (_, i) => i)) as number[]).length).toBe(20);
    const a: Record<string, unknown> = { id: 1 };
    a.self = a;
    expect(sanitize(a)).toEqual({ id: 1, self: "[circular]" });
  });
});

describe("messageOf", () => {
  it("reads errors, strings and other values", () => {
    expect(messageOf(new Error("boom"))).toBe("boom");
    expect(messageOf("plain")).toBe("plain");
    expect(messageOf({ code: 1, token: "t" })).toBe('{"code":1,"token":"[redacted]"}');
  });
});

describe("buildErrorRecord", () => {
  it("carries where, what and when, with params sanitized", () => {
    const err = new TypeError("bad");
    const r = buildErrorRecord({ source: "api", module: "apiClient", functionName: "rawApiFetch", endpoint: "GET /v1/x", status: 500, errorCode: "API_INTERNAL_ERROR", requestId: "r1", message: "bad", error: err, params: { password: "p", a: 1 } });
    expect(r).toMatchObject({ app: "Quarry", source: "api", errorType: "TypeError", module: "apiClient", functionName: "rawApiFetch", endpoint: "GET /v1/x", status: 500, errorCode: "API_INTERNAL_ERROR", requestId: "r1", params: { password: "[redacted]", a: 1 } });
    expect(r.stack).toContain("TypeError");
    expect(new Date(r.timestamp).toString()).not.toBe("Invalid Date");
  });
});

describe("logError", () => {
  it("prints one searchable block plus the record", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logError({ source: "network", module: "apiClient", message: "Network request failed", errorCode: "CLIENT_NETWORK_FAILURE", endpoint: "GET /v1/x" });
    expect(spy).toHaveBeenCalledOnce();
    const [text, record] = spy.mock.calls[0];
    expect(text).toContain("[App] [network] CLIENT_NETWORK_FAILURE: Network request failed");
    expect(text).toContain("endpoint:  GET /v1/x");
    expect(record).toMatchObject({ source: "network" });
  });

  it("never throws, even when the console does", () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("console broke");
    });
    expect(() => logError({ source: "ui", module: "m", message: "x" })).not.toThrow();
  });
});
