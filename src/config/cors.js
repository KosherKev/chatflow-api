const cors = require("cors");

// ─── Allowlist resolution ──────────────────────────────────────────────────────
// CLIENT_URL may be a single origin or a comma-separated list (dashboard,
// staging, etc). No wildcard fallback — an unset/empty CLIENT_URL means
// "no origins allowed" for the restricted policy, never "*".
const parseOrigins = (raw) => {
  if (!raw) return [];
  return raw
    .split(",")
    .map((o) => o.trim().replace(/\/$/, "")) // trim + drop trailing slash
    .filter(Boolean);
};

const allowedOrigins = parseOrigins(process.env.CLIENT_URL);

if (allowedOrigins.length === 0) {
  if (process.env.NODE_ENV === "production") {
    // Fail loudly and refuse to start rather than silently falling back to a
    // wildcard/open origin in production. Matches the audit's recommendation
    // for the equivalent Texify finding.
    throw new Error(
      "CLIENT_URL is not set. Refusing to start in production with no CORS " +
        "allowlist configured (no wildcard fallback). Set CLIENT_URL to a " +
        "comma-separated list of allowed origins (e.g. your dashboard URL) " +
        "in the deployment environment."
    );
  }
  console.warn(
    "⚠️  CLIENT_URL is not set — CORS will reject ALL cross-origin requests " +
      "to non-widget/upload routes until it's set in .env."
  );
}

// ─── Restricted policy ─────────────────────────────────────────────────────────
// For auth, tenant, agents, conversations, messages, properties — anything
// that isn't meant to be called from an arbitrary customer domain. Requests
// with no Origin header (curl, server-to-server, same-origin navigation like
// the accept-invite page) are allowed through since CORS only governs
// browser cross-origin fetches.
const restrictedCors = cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(Object.assign(new Error("Not allowed by CORS"), { status: 403 }));
  },
  credentials: true,
});

// ─── Open policy ────────────────────────────────────────────────────────────────
// For /api/v1/widget/* and /api/v1/upload — these must work from any customer
// domain by design (the whole point of an embeddable widget script). Safe to
// leave open because this app has zero cookie-based auth anywhere (verified:
// no res.cookie/req.cookies usage) — every route, including these, is
// Bearer-token authenticated, so reflecting the request origin here does not
// expose any ambient/cookie-based credential to a malicious page. credentials
// is left false since no cookies are ever involved.
const openCors = cors({
  origin: true,
  credentials: false,
});

module.exports = { restrictedCors, openCors, allowedOrigins };
