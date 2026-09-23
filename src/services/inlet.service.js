/**
 * Thin lazy wrapper around @bevingh/sdk-node — ChatFlow's link to inlet (the
 * operator's alert queue, flag service and immutable audit trail). ESM-only
 * package, so it's loaded with dynamic import() like conduit.service.js.
 *
 * Optional by design: with INLET_SECRET_KEY or INLET_PRODUCT_ID unset, every
 * function here is a no-op and flags return their fallback. Nothing here ever
 * throws into the caller — an inlet outage must never break a request.
 *
 *   INLET_SECRET_KEY   sk_live_… (server-only), from inlet → Products → Keys
 *   INLET_PRODUCT_ID   prd_… for ChatFlow
 *   INLET_API_URL      optional; defaults to the SDK's production API
 */

const config = () => ({
  apiKey: process.env.INLET_SECRET_KEY || "",
  productId: process.env.INLET_PRODUCT_ID || "",
  baseUrl: process.env.INLET_API_URL || undefined,
});

const isConfigured = () => {
  const c = config();
  return Boolean(c.apiKey && c.productId);
};

let cached = { key: null, promise: null };

const getClient = async () => {
  const c = config();
  const key = `${c.baseUrl}|${c.apiKey}`;
  if (cached.key !== key) {
    cached = {
      key,
      promise: import("@bevingh/sdk-node").then((m) =>
        ({ mod: m, client: new m.InletClient({ apiKey: c.apiKey, ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}) }) })
      ),
    };
  }
  return cached.promise;
};

const describe = (err) => (err?.status ? `${err.status} ${err.message}` : err?.message || String(err));

/**
 * Raise an alert (module "alert"). type: health_check_failed | error_spike |
 * custom_alert; severity is required by inlet. Always pass a dedupeKey so a
 * repeating failure is one event with a count, not a flood.
 * @returns {Promise<boolean>} whether inlet accepted it
 */
const alert = async ({ type, severity, dedupeKey, payload }) => {
  if (!isConfigured()) return false;
  try {
    const { client } = await getClient();
    await client.sendEvent({ productId: config().productId, module: "alert", type, severity, dedupeKey, payload });
    return true;
  } catch (err) {
    console.warn(`inlet: alert ${type} not sent: ${describe(err)}`);
    return false;
  }
};

/**
 * Record a notable admin/account action in inlet's immutable audit trail.
 * type: admin_action | permission_change | data_export | config_change.
 * @returns {Promise<boolean>} whether inlet accepted it
 */
const audit = async ({ type, actorLabel, action, targetType, targetId, before, after, reason }) => {
  if (!isConfigured()) return false;
  try {
    const { client } = await getClient();
    await client.sendAuditEvent({
      productId: config().productId,
      type, actorLabel, action, targetType, targetId: String(targetId),
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      ...(reason ? { reason } : {}),
    });
    return true;
  } catch (err) {
    console.warn(`inlet: audit ${action} not sent: ${describe(err)}`);
    return false;
  }
};

/** "email (role)" for the caller of a protect()-ed request — stored as-is by inlet. */
const actorFromRequest = (req) => {
  if (req.userType === "tenant") return `${req.tenant?.email || req.userId} (owner)`;
  if (req.userType === "agent") return `${req.agent?.email || req.userId} (${req.agent?.role || "agent"})`;
  return String(req.userId || "unknown");
};

// ─── Feature flags ───────────────────────────────────────────────────────────

const FLAGS_RETRY_MS = 60 * 1000;
let flags = null;
let retryTimer = null;

/**
 * Start the flag cache (first fetch + 30 s background refresh). Call once at
 * boot, without awaiting on the request path. Until the first fetch succeeds
 * every isFlagEnabled() call returns its fallback; a failed first fetch is
 * retried every minute (the SDK itself only refreshes after a good start).
 */
const startFlags = async () => {
  if (!isConfigured() || flags) return false;
  clearTimeout(retryTimer);
  retryTimer = null;
  try {
    const c = config();
    const { mod } = await getClient();
    const client = new mod.FlagsClient({ apiKey: c.apiKey, ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}) });
    await client.start();
    flags = client;
    return true;
  } catch (err) {
    console.warn(`inlet: flags not loaded, using fallbacks (retrying in 60s): ${describe(err)}`);
    retryTimer = setTimeout(startFlags, FLAGS_RETRY_MS);
    retryTimer.unref?.();
    return false;
  }
};

const stopFlags = () => {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (flags) flags.stop();
  flags = null;
};

/**
 * Synchronous, cache-only. `fallback` is the answer when inlet isn't
 * configured, hasn't loaded yet, or has no flag with this key.
 */
const isFlagEnabled = (key, { stableUserId, fallback = false } = {}) => {
  if (!flags) return fallback;
  try {
    return flags.isEnabled(key, stableUserId ? { stableUserId: String(stableUserId) } : {}, { failOpen: fallback });
  } catch {
    return fallback;
  }
};

module.exports = { isConfigured, alert, audit, actorFromRequest, startFlags, stopFlags, isFlagEnabled };
