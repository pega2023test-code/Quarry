import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

/**
 * SSRF guard for every server-side fetch of a URL that came from user data
 * (template media/attachments, Meta header uploads). Rules:
 *
 *  - https only, default port only (443);
 *  - every address the hostname resolves to must be public — private,
 *    loopback, link-local (incl. the 169.254.169.254 cloud-metadata
 *    endpoint), CGNAT, multicast, reserved and unique-local v6 are refused;
 *  - the check runs inside the socket's own DNS lookup, so the address that
 *    is validated is the address that is connected to (no DNS-rebinding
 *    window between "check" and "fetch");
 *  - redirects are followed manually (max 3), each hop re-validated;
 *  - bodies are capped (maxBytes) and the whole request has a timeout.
 */

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function isBlockedV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

/** Expands an IPv6 literal to 8 hextets (handles ::, and an embedded v4 tail). */
function expandV6(ip: string): number[] {
  let addr = ip.toLowerCase().split("%")[0];
  const v4Tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const n = ipv4ToInt(v4Tail[1]);
    addr = addr.slice(0, -v4Tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  const fill = tail !== undefined ? new Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((x) => parseInt(x || "0", 16));
}

function isBlockedV6(ip: string): boolean {
  const x = expandV6(ip);
  const allZeroUntil = (i: number) => x.slice(0, i).every((v) => v === 0);
  if (allZeroUntil(8)) return true; // ::
  if (allZeroUntil(7) && x[7] === 1) return true; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible — judge the embedded v4.
  if (allZeroUntil(5) && (x[5] === 0xffff || x[5] === 0)) {
    return isBlockedV4(`${x[6] >> 8}.${x[6] & 0xff}.${x[7] >> 8}.${x[7] & 0xff}`);
  }
  if (x[0] === 0x64 && x[1] === 0xff9b) return true; // NAT64 (can reach v4 internals), including 64:ff9b:1::/48
  if (x[0] === 0x2002) return true; // 6to4 (embeds an IPv4 address)
  if (x[0] === 0x2001 && x[1] === 0) return true; // Teredo (embeds an IPv4 address)
  if ((x[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((x[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((x[0] & 0xff00) === 0xff00) return true; // multicast
  if (x[0] === 0x2001 && x[1] === 0x0db8) return true; // documentation
  return false;
}

/** True for any address a server-side fetch must never reach. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family === 6) return isBlockedV6(ip);
  return true; // not an IP at all — refuse
}

/** Static checks that need no DNS: scheme, port, credentials, literal IPs. */
export function assertSafeUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("Invalid URL");
  }
  if (url.protocol !== "https:") throw new UnsafeUrlError("Only https URLs are allowed");
  if (url.port && url.port !== "443") throw new UnsafeUrlError("Only the default https port is allowed");
  if (url.username || url.password) throw new UnsafeUrlError("URLs with credentials are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isPrivateAddress(host)) throw new UnsafeUrlError("URL points at a private address");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new UnsafeUrlError("URL points at an internal host");
  return url;
}

/** dns.lookup replacement that refuses to hand the socket a private address. */
function guardedLookup(
  hostname: string,
  options: { all?: boolean } & Record<string, unknown>,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as LookupAddress[];
    if (!list.length) return callback(Object.assign(new Error(`No addresses for ${hostname}`), { code: "ENOTFOUND" }), "", 0);
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad) return callback(new UnsafeUrlError(`${hostname} resolves to a private address`), "", 0);
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** GET by default. A POST is never redirected (a redirect would resend the body somewhere the person did not name). */
  method?: "GET" | "POST";
  body?: string | Buffer;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  contentType: string | null;
  body: Buffer;
}

const DEFAULTS = { maxBytes: 10 * 1024 * 1024, timeoutMs: 15_000, maxRedirects: 3 };
type Resolved = Required<Pick<SafeFetchOptions, "maxBytes" | "timeoutMs" | "maxRedirects">> & SafeFetchOptions;

function getOnce(url: URL, opts: Resolved, deadline: number): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new UnsafeUrlError("Request timed out"));
    const req = httpsRequest(
      url,
      {
        method: opts.method ?? "GET",
        lookup: guardedLookup as never,
        timeout: remaining,
        headers: { "user-agent": "App-Fetch/1.0", accept: "*/*", ...(opts.body !== undefined ? { "content-length": String(Buffer.byteLength(opts.body)) } : {}), ...opts.headers },
      },
      (res) => {
        const declared = Number(res.headers["content-length"] ?? 0);
        if (declared > opts.maxBytes) {
          res.destroy();
          return reject(new UnsafeUrlError(`Response larger than ${opts.maxBytes} bytes`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) {
            res.destroy();
            reject(new UnsafeUrlError(`Response larger than ${opts.maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new UnsafeUrlError("Request timed out")));
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** GETs (or POSTs to) a user-supplied URL under the SSRF rules above. Throws UnsafeUrlError
 * for a refused URL; network errors propagate as-is. A non-2xx response is
 * returned (ok: false), not thrown. */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const opts = { ...DEFAULTS, ...options };
  const deadline = Date.now() + opts.timeoutMs;
  let url = assertSafeUrlShape(rawUrl);
  for (let hop = 0; ; hop++) {
    const res = await getOnce(url, opts, deadline);
    if ((opts.method ?? "GET") === "GET" && res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop >= opts.maxRedirects) throw new UnsafeUrlError("Too many redirects");
      url = assertSafeUrlShape(new URL(String(res.headers.location), url).toString());
      continue;
    }
    const ct = res.headers["content-type"];
    return { ok: res.status >= 200 && res.status < 300, status: res.status, contentType: Array.isArray(ct) ? ct[0] : ct ?? null, body: res.body };
  }
}

/**
 * For hosts that aren't fetched over HTTP but are still dialled server-side
 * (SMTP / IMAP): resolves the host and refuses private/loopback/link-local
 * targets. Not rebinding-proof on its own (the mail client resolves again),
 * but blocks pointing a connection at internal infrastructure directly.
 */
export async function assertPublicHost(host: string): Promise<void> {
  const bare = host.trim().replace(/^\[|\]$/g, "");
  if (!bare) throw new UnsafeUrlError("Host is required");
  if (isIP(bare)) {
    if (isPrivateAddress(bare)) throw new UnsafeUrlError("Host points at a private address");
    return;
  }
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(bare)) throw new UnsafeUrlError("Host points at an internal name");
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) =>
    dnsLookup(bare, { all: true }, (err, list) => (err ? reject(err) : resolve(list as LookupAddress[])))
  );
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new UnsafeUrlError("Host resolves to a private address");
}
