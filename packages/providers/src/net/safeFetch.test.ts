import { describe, expect, it } from "vitest";
import { assertPublicHost, assertSafeUrlShape, isPrivateAddress, safeFetch, UnsafeUrlError } from "./safeFetch";

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1",
    "127.255.0.9",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "fc12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe", // 169.254.169.254, hex form
    "64:ff9b::a00:1",
    "ff02::1",
    "2002:7f00:1::1", // 6to4 of 127.0.0.1
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
    "64:ff9b:1::1",
    "not-an-ip",
  ])("blocks %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows public %s", (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("assertSafeUrlShape", () => {
  it.each([
    "http://example.com/a.png",
    "file:///etc/passwd",
    "gopher://example.com",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://169.254.169.254/latest/meta-data",
    "https://example.com:8443/x",
    "https://user:pass@example.com/x",
    "https://localhost/x",
    "https://metadata.google.internal/x",
    "not a url",
  ])("refuses %s", (url) => {
    expect(() => assertSafeUrlShape(url)).toThrow(UnsafeUrlError);
  });

  it("accepts a plain public https URL", () => {
    expect(assertSafeUrlShape("https://abc.supabase.co/storage/v1/object/public/kb-assets/p/x.png").hostname).toBe("abc.supabase.co");
  });
});

describe("safeFetch", () => {
  it("refuses before any network access for a private literal", async () => {
    await expect(safeFetch("https://10.0.0.5/secret")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("refuses a hostname that resolves to loopback", async () => {
    // localtest.me style names aren't guaranteed offline; `localhost` is
    // refused by name before DNS, so use a raw resolution check instead.
    await expect(assertPublicHost("localhost")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHost("127.0.0.1")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHost("[::1]")).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe("safeFetch with a body", () => {
  it("applies the same address rules to a POST", async () => {
    await expect(safeFetch("https://10.0.0.5/hook", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(safeFetch("http://example.com/hook", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(safeFetch("https://169.254.169.254/latest", { method: "POST", body: "x", headers: { a: "b" } })).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});
