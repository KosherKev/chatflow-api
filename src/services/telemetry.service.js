/**
 * Central request logging via @bevingh/telemetry → central-logging-service
 * (alongside morgan, which still logs to stdout). ESM-only package, so it's
 * loaded with dynamic import() like conduit.service.js / inlet.service.js.
 *
 * Optional: with TELEMETRY_COLLECTOR_URL or TELEMETRY_API_KEY unset (or
 * ENABLE_TELEMETRY=false) the middleware just calls next(). Never throws into a
 * request. Requires @bevingh/telemetry ≥ 0.2.2: since 0.2.1 the log middleware
 * redacts credential headers/keys/URL params and ships no bodies by default
 * (0.2.0 shipped them raw); 0.2.2 logs the full request path.
 *
 *   TELEMETRY_COLLECTOR_URL   central-logging-service origin
 *   TELEMETRY_API_KEY         per-app key with the logs:write scope
 *   ENABLE_TELEMETRY          "false" to switch off without unsetting the above
 *
 * metadata.userId: every entry for a request made by a signed-in ChatFlow user
 * carries that user's id (id only: no email, name or token), so Helply can find a
 * customer's lines. It is the Mongo _id (24-hex string) of the Tenant (owner
 * dashboard login) or the Agent (invited team member), the same id the app puts
 * in the session JWT's `id`. Widget visitors are not covered. Requests with no
 * known user (health, unauthenticated routes, failed logins) omit the field.
 * Set by `protect` (req.userId) or, for the auth routes that mint a session,
 * by tagUser(res, id).
 */

const APP_ID = "chatflow";

// ChatFlow-specific extras on top of the package's credential defaults: visitor
// and tenant contact details can appear in query strings (e.g. GET /admin/tenants?email=).
const REDACT_KEYS = [/e-?mail/i, /phone/i, /msisdn/i];

const config = () => ({
  enabled: process.env.ENABLE_TELEMETRY !== "false",
  collectorUrl: (process.env.TELEMETRY_COLLECTOR_URL || "").replace(/\/$/, ""),
  apiKey: process.env.TELEMETRY_API_KEY || "",
});

const isConfigured = () => {
  const c = config();
  return Boolean(c.enabled && c.collectorUrl && c.apiKey);
};

let state = null; // { client, middleware } once loaded
let loading = null;

/** Record which signed-in user a request belongs to, for the log entry. Id only. */
const tagUser = (res, id) => {
  if (id && res && res.locals) res.locals.logUserId = String(id);
};

const userIdFor = (req, res) => {
  const id = res.locals?.logUserId || req.userId;
  return id ? String(id) : null;
};

/** Build the client + redacting middleware once. Resolves to null when unconfigured or on failure. */
const load = () => {
  if (state) return Promise.resolve(state);
  if (!isConfigured()) return Promise.resolve(null);
  if (!loading) {
    const c = config();
    loading = Promise.all([import("@bevingh/telemetry"), import("@bevingh/telemetry/adapters/express")])
      .then(([core, adapter]) => {
        const client = core.createTelemetryClient({
          appId: APP_ID,
          collectorUrl: c.collectorUrl,
          apiKey: c.apiKey,
          onReportError: (err, context) =>
            console.warn(`telemetry: ${context} failed: ${err?.message || String(err)}`),
        });
        // One tiny middleware per request so `redact` can see that request's user
        // (it runs at response finish, after auth). Bodies stay off.
        const middleware = (req, res, next) =>
          adapter.createLogMiddleware({
            client,
            redactKeys: REDACT_KEYS,
            redact: (entry) => {
              const userId = userIdFor(req, res);
              return userId ? { ...entry, metadata: { ...entry.metadata, userId } } : entry;
            },
          })(req, res, next);
        state = { client, middleware };
        return state;
      })
      .catch((err) => {
        console.warn(`telemetry: not started: ${err?.message || String(err)}`);
        loading = null; // allow a later retry
        return null;
      });
  }
  return loading;
};

/**
 * Express middleware, mounted once at startup. Starts loading immediately;
 * requests that arrive before the ESM import resolves aren't shipped.
 */
const requestLogger = () => {
  load();
  return (req, res, next) => {
    if (!state) return next();
    try {
      return state.middleware(req, res, next);
    } catch {
      return next();
    }
  };
};

/** Flush + stop (tests / graceful shutdown). */
const stop = async () => {
  const s = state;
  state = null;
  loading = null;
  if (s) await s.client.stop().catch(() => {});
};

module.exports = { APP_ID, tagUser, isConfigured, load, requestLogger, stop, REDACT_KEYS };
