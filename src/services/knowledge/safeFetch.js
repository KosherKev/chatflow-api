/**
 * SSRF-safe HTTP(S) fetching for the website indexer (AI plan A2).
 *
 * Tenants control the URL, and this runs on OUR servers, so it must never be a
 * way to reach internal services (cloud metadata, localhost, private ranges).
 * Defences, in layers:
 *  1. scheme http/https only, no credentials in the URL, only ports 80/443
 *  2. IP-literal hosts are checked directly (the WHATWG URL parser already
 *     normalises decimal/hex/octal tricks like http://2130706433 to 127.0.0.1)
 *  3. hostnames are resolved by OUR lookup function, which rejects the whole
 *     request if ANY returned address is non-public — and the socket connects
 *     to exactly the address that was validated, so DNS rebinding between
 *     "check" and "connect" is impossible
 *  4. redirects are followed manually, each hop re-validated, same host only
 *  5. hard caps on time and bytes; no cookies, no auth headers, no compression
 * `allowIps` (exact addresses) exists ONLY so tests can reach a fixture server on
 * 127.0.0.1; it is a function argument, never read from the environment.
 */
const dns = require("node:dns");
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");

class SsrfError extends Error {
  constructor(message) { super(message); this.name = "SsrfError"; this.code = "SSRF_BLOCKED"; }
}
class FetchError extends Error {
  constructor(message, code = "FETCH_FAILED") { super(message); this.name = "FetchError"; this.code = code; }
}

// ─── IP classification ───────────────────────────────────────────────────────

const v4ToInt = (ip) => ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
const inV4 = (ip, cidr) => {
  const [base, bits] = cidr.split("/");
  const mask = bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
};
const BLOCKED_V4 = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
];

/** Expand any valid IPv6 text to 8 16-bit groups, or null. Handles "::" and an embedded dotted IPv4. */
const parseV6 = (text) => {
  let s = text.replace(/^\[|\]$/g, "").split("%")[0];
  if (!net.isIPv6(s)) return null;
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = v4ToInt(dotted[1]);
    s = s.slice(0, -dotted[1].length) + ((n >>> 16) & 0xffff).toString(16) + ":" + (n & 0xffff).toString(16);
  }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : null;
  const groups = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.length === 8 ? groups.map((g) => parseInt(g || "0", 16)) : null;
};
const v4FromGroups = (a, b) => `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;

/** True if the address is anything other than an ordinary public unicast address. */
const isBlockedIp = (address) => {
  if (net.isIPv4(address)) return BLOCKED_V4.some((c) => inV4(address, c));
  const g = parseV6(address);
  if (!g) return true; // unparseable → refuse
  if (g.every((x) => x === 0)) return true;                                   // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;        // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true;                                // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true;                                // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true;                                // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                        // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isBlockedIp(v4FromGroups(g[6], g[7])); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return isBlockedIp(v4FromGroups(g[6], g[7]));                     // ::a.b.c.d (deprecated compat)
  if (g[0] === 0x0064 && g[1] === 0xff9b) return isBlockedIp(v4FromGroups(g[6], g[7]));                     // 64:ff9b::/96 NAT64
  if (g[0] === 0x2002) return isBlockedIp(v4FromGroups(g[1], g[2]));                                        // 6to4
  return false;
};

// ─── URL validation ──────────────────────────────────────────────────────────

const BLOCKED_NAMES = (h) => h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localdomain");

/** Throws SsrfError unless the URL is an acceptable public http(s) target (syntactic checks + IP literals). */
const assertPublicUrl = (input, { allowIps = [], allowAnyPort = false } = {}) => {
  let u;
  try { u = new URL(input); } catch { throw new SsrfError("That isn't a valid URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SsrfError("Only http and https URLs can be indexed");
  if (u.username || u.password) throw new SsrfError("URLs with credentials are not allowed");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (!allowAnyPort && port !== 80 && port !== 443) throw new SsrfError("Only standard web ports (80/443) can be indexed");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new SsrfError("That URL has no host");
  if (net.isIP(host)) {
    if (isBlockedIp(host) && !allowIps.includes(host)) throw new SsrfError("That address is not a public website");
  } else if (BLOCKED_NAMES(host)) {
    throw new SsrfError("That host name is not a public website");
  }
  return u;
};

/** dns.lookup replacement that refuses the connection if ANY resolved address is non-public. */
const makeSafeLookup = ({ dnsLookup = dns.lookup, allowIps = [] } = {}) => (hostname, options, cb) => {
  if (typeof options === "function") { cb = options; options = {}; }
  dnsLookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs?.length) return cb(new FetchError(`Could not resolve ${hostname}`, "DNS_FAILED"));
    const bad = addrs.find((a) => isBlockedIp(a.address) && !allowIps.includes(a.address));
    if (bad) return cb(new SsrfError("That host resolves to a non-public address"));
    if (options?.all) return cb(null, addrs);
    return cb(null, addrs[0].address, addrs[0].family);
  });
};

// ─── fetching ────────────────────────────────────────────────────────────────

const DEFAULTS = { timeoutMs: 8000, maxBytes: 512 * 1024, maxRedirects: 3, userAgent: "ChatFlowBot/1.0 (website indexer for a site owner who enabled it)" };
const sameHost = (a, b) => {
  const strip = (h) => h.toLowerCase().replace(/^www\./, "");
  return strip(a.hostname) === strip(b.hostname) && (a.port || "") === (b.port || "") ;
};

const requestOnce = (url, opts) => new Promise((resolve, reject) => {
  const lib = url.protocol === "https:" ? https : http;
  const req = lib.request(url, {
    method: "GET",
    agent: false,                 // fresh socket per request; nothing pooled across hosts
    lookup: opts.lookup,
    timeout: opts.timeoutMs,
    headers: { "user-agent": opts.userAgent, accept: "text/html,text/plain;q=0.9,*/*;q=0.1", "accept-encoding": "identity" },
  }, (res) => {
    const chunks = [];
    let size = 0;
    let truncated = false;
    res.on("data", (c) => {
      size += c.length;
      if (size > opts.maxBytes) { truncated = true; res.destroy(); return; }
      chunks.push(c);
    });
    const done = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated });
    res.on("end", done);
    res.on("close", () => { if (truncated) done(); });
    res.on("error", (e) => (truncated ? done() : reject(e)));
  });
  req.on("timeout", () => req.destroy(new FetchError("The site took too long to respond", "TIMEOUT")));
  req.on("error", reject);
  req.end();
});

/**
 * GET a page safely. Follows up to `maxRedirects` same-host redirects, re-validating each hop.
 * @returns {{status, headers, body:Buffer, truncated:boolean, url:string}}
 */
const safeGet = async (startUrl, options = {}) => {
  const opts = { ...DEFAULTS, ...options };
  const guard = { allowIps: opts.allowIps || [], allowAnyPort: !!opts.allowAnyPort };
  opts.lookup = makeSafeLookup({ dnsLookup: opts.dnsLookup, allowIps: guard.allowIps });
  let url = assertPublicUrl(startUrl, guard);
  const origin = url;
  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    let res;
    try { res = await requestOnce(url, opts); }
    catch (err) {
      if (err instanceof SsrfError || err instanceof FetchError) throw err;
      if (err.code === "ERR_INVALID_URL") throw new SsrfError("That isn't a valid URL");
      throw new FetchError(`Could not fetch ${url.origin}: ${err.code || err.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      let next;
      try { next = new URL(res.headers.location, url); } catch { throw new FetchError("The site sent an invalid redirect"); }
      assertPublicUrl(next.href, guard);                       // re-validate EVERY hop
      if (!sameHost(origin, next)) throw new FetchError("The site redirected to a different domain", "CROSS_HOST_REDIRECT");
      url = next;
      continue;
    }
    return { ...res, url: url.href };
  }
  throw new FetchError("Too many redirects", "TOO_MANY_REDIRECTS");
};

module.exports = { safeGet, assertPublicUrl, isBlockedIp, makeSafeLookup, sameHost, SsrfError, FetchError, DEFAULTS };
