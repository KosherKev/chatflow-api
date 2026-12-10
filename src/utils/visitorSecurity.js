/**
 * Security helpers for the public visitor surface (widget REST + visitor socket).
 * Everything a visitor sends is untrusted; nothing here trusts a client-supplied
 * identifier as proof of who the visitor is.
 */
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const { getEffectivePlan } = require("../services/entitlement.service");

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const WIDGET_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A real string that looks like a Mongo ObjectId. Rejects operator objects, arrays, numbers. */
const isObjectIdString = (v) => typeof v === "string" && OBJECT_ID.test(v);
const isWidgetId = (v) => typeof v === "string" && WIDGET_ID.test(v);

/** A trimmed, non-empty string of at most `max` chars, else null. */
const cleanString = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** Only http(s) URLs are kept for the page a visitor is on (it is shown as a link to agents). */
const cleanPageUrl = (v) => {
  const s = cleanString(v, 2048);
  return s && /^https?:\/\//i.test(s) ? s : null;
};

// ─── resume proof ────────────────────────────────────────────────────────────
// A visitorId alone is NOT a credential. Resuming a session requires the visitor
// token that this server signed for it. An expired token still proves that the
// bearer was issued the session, so it is honoured for VISITOR_RESUME_MAX_DAYS
// after issue (the widget's silent re-auth after the 30-day token expires).

const resumeWindowMs = () => (Number(process.env.VISITOR_RESUME_MAX_DAYS) || 180) * 24 * 60 * 60 * 1000;

/**
 * @returns {{visitorId:string, propertyId:string}|null} the identity proven by the
 * Authorization bearer token, or null. Signature, algorithm, token type and age
 * are all checked; the caller must still compare propertyId with the property.
 */
const readResumeProof = (req) => {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  try {
    const d = jwt.verify(header.slice(7), process.env.JWT_ACCESS_SECRET, { algorithms: ["HS256"], ignoreExpiration: true });
    if (d.type !== "visitor" || typeof d.visitorId !== "string" || typeof d.propertyId !== "string") return null;
    if (typeof d.iat !== "number" || Date.now() - d.iat * 1000 > resumeWindowMs()) return null;
    return { visitorId: d.visitorId, propertyId: d.propertyId };
  } catch {
    return null;
  }
};

// ─── domain restriction ──────────────────────────────────────────────────────

const hostOf = (value) => {
  if (typeof value !== "string" || !value.trim()) return null;
  const s = value.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
};

// An allowed-domain entry is either a plain host ("example.com": that host and its subdomains)
// or a wildcard pattern: "*.example.com" (subdomains only, not example.com itself) or a partial
// label such as "myapp-*.vercel.app" (matches within that one label, e.g. preview deployments).
const MAX_ALLOWED_DOMAINS = 20;
// Suffixes anyone can register names under: "*.<these>" would allow strangers' sites.
const SHARED_SUFFIXES = new Set([
  "vercel.app", "netlify.app", "onrender.com", "github.io", "gitlab.io", "pages.dev", "workers.dev", "web.app",
  "firebaseapp.com", "herokuapp.com", "azurewebsites.net", "cloudfront.net", "appspot.com", "run.app", "fly.dev", "railway.app",
  "co.uk", "org.uk", "ac.uk", "com.gh", "org.gh", "edu.gh", "gov.gh", "com.ng", "co.za", "co.ke", "com.au",
]);
const LABEL = /^[a-z0-9_*](?:[a-z0-9_*-]*[a-z0-9_*])?$|^[a-z0-9]+$/;

/** Normalise one entry (scheme, path and port removed; lower-cased). Returns null when it isn't a safe domain or pattern. */
const normalizeAllowedEntry = (value) => {
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[\/?#]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
  if (!s || s.length > 253) return null;
  if (!s.includes("*")) {
    const host = hostOf(s);
    return host && !s.includes("@") && !/\s/.test(s) ? host : null;
  }
  const labels = s.split(".");
  if (labels.length < 3 || !labels.every((l) => LABEL.test(l))) return null;
  const [first, ...rest] = labels;
  if (!first.includes("*") || rest.some((l) => l.includes("*"))) return null; // "*" only in the left-most label
  const suffix = rest.join(".");
  if (first === "*") return SHARED_SUFFIXES.has(suffix) ? null : s;
  // partial label: needs enough fixed text to identify your own project
  if (first.replace(/[*-]/g, "").length < 3) return null;
  return s;
};

const matchesEntry = (entry, from) => {
  const allowed = normalizeAllowedEntry(entry);
  if (!allowed) return false;
  if (!allowed.includes("*")) return from === allowed || from.endsWith(`.${allowed}`);
  const [first, ...rest] = allowed.split(".");
  const suffix = `.${rest.join(".")}`;
  if (!from.endsWith(suffix)) return false;
  const head = from.slice(0, -suffix.length);
  if (first === "*") return head.length > 0; // any depth of subdomain
  const re = new RegExp(`^${first.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[a-z0-9_-]*")}$`);
  return re.test(head);
};

/**
 * Is a request from `origin`/`referer` allowed by one entry, or any of a list?
 * Compares parsed HOSTNAMES. (The previous substring check let
 * "shop.example.test.evil.test" and "evil.test/?u=shop.example.test" through.)
 * A browser always sends Origin or Referer on a cross-origin request; a request
 * with neither is refused when a restriction is on. This stops other SITES
 * embedding the widget; it cannot stop a non-browser client that forges the header.
 */
const hostAllowed = (allowed, { origin, referer } = {}) => {
  const from = hostOf(origin) || hostOf(referer);
  if (!from) return false;
  return [].concat(allowed).some((entry) => matchesEntry(entry, from));
};

/** The property's website plus any extra allowed domains. */
const allowedEntries = (property) => [property?.domain, ...(property?.settings?.allowedDomains || [])].filter(Boolean);

/**
 * Resolve whether the property's domain restriction (a Pro feature) applies and,
 * if so, whether this request passes. A lapsed tenant's restriction switches off
 * with Pro, like every other Pro feature (PAYMENTS_PLAN §7).
 */
const originPermitted = async (property, { origin, referer } = {}) => {
  const allowed = allowedEntries(property);
  if (!property?.settings?.domainRestrictionEnabled || !allowed.length) return true;
  if ((await getEffectivePlan(property.tenantId)) !== "pro") return true;
  return hostAllowed(allowed, { origin, referer });
};

// ─── abuse: unbounded visitor creation ───────────────────────────────────────

const newVisitorLimit = () => Number(process.env.RATE_LIMIT_VISITOR_MAX) || 100;
const newVisitorLimiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_VISITOR_WINDOW_MS) || 60 * 60 * 1000,
  limit: newVisitorLimit,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({ status: "error", message: "Too many new chat sessions from this network. Please try again later." }),
});

/** Count one NEW visitor against the caller's IP. Resolves false (429 already sent) when over the limit. */
const allowNewVisitor = async (req, res) => {
  let passed = false;
  await newVisitorLimiter(req, res, () => { passed = true; });
  return passed;
};

module.exports = { isObjectIdString, isWidgetId, cleanString, cleanPageUrl, readResumeProof, hostAllowed, originPermitted, allowNewVisitor, hostOf, normalizeAllowedEntry, MAX_ALLOWED_DOMAINS };
