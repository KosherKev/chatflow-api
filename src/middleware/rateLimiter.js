const rateLimit = require("express-rate-limit");
const { error } = require("../utils/apiResponse");

// ─── Shared 429 handler ────────────────────────────────────────────────────────
// Matches ChatFlow's standard response envelope ({ status, message, data })
// instead of express-rate-limit's plain-text default.
const rateLimitHandler = (req, res) => {
  return error(res, "Too many requests. Please try again later.", 429);
};

// ─── Strict limiter — auth-adjacent, abuse-prone routes ───────────────────────
// Applied to: POST /api/v1/auth/login, /register, /forgot-password,
// /reset-password, and POST /api/v1/agents/accept-invite.
//
// This is ONE shared instance reused across all 5 routes (same convention as
// Texify's rateLimiter.js, which reuses a single `authLimiter` across
// register/login/etc.) — meaning it's a single combined per-IP budget across
// all 5 actions, not 5 independent budgets. That's a deliberate choice, not
// an oversight: a shared budget closes the gap where an attacker could get
// 15 attempts on login *and* 15 more on register *and* 15 more on
// forgot-password from the same IP by spreading requests across routes.
//
// 15 requests / 15 minutes per IP, shared across the 5 routes. Higher than
// Texify's per-route 5/15min specifically because this one budget now has to
// cover a wider mix of actions than pure login-guessing — a single legitimate
// user's self-service password reset alone is ~2-3 units (forgot-password +
// reset-password + a follow-up login), and several such users can share one
// IP behind NAT/office wifi. 15 keeps real brute-force/credential-stuffing
// volumes well out of reach while giving realistic headroom for a handful of
// legitimate users sharing an egress IP.
const authLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_AUTH_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_AUTH_MAX, 10) || 15,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

// Verification mail resend: a mailbox must not be flooded. Per-account 60 s cooldown is enforced
// in the service; this caps a single IP.
const verifyResendLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_VERIFY_WINDOW_MS, 10) || 60 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_VERIFY_MAX, 10) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

// ─── General limiter — everything else, including public widget traffic ──────
// 300 requests / 15 minutes per IP. Mounted globally per top-level router
// (server.js) so it also covers the 5 strict-limited routes (stacked — the
// strict limiter will always trip first there since it's tighter). Sized high
// enough to accommodate the widget's normal chatter for many concurrent
// visitors that may share one IP (corporate NAT, campus wifi): widget init on
// every page load, visitor registration, message polling/history fetches, and
// file uploads can add up quickly per visitor, and many visitors can sit
// behind the same egress IP.
const generalLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_GENERAL_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_GENERAL_MAX, 10) || 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

module.exports = { authLimiter, generalLimiter, verifyResendLimiter };
