/**
 * Thin lazy wrapper around @bevingh/conduit-client. The package is ESM-only
 * and this codebase is CommonJS, so it's loaded with dynamic import() (works on
 * every supported Node version) and cached per credential set.
 */
const { getBillingConfig } = require("../config/billing");

let cached = { key: null, promise: null };

const getConduit = async () => {
  const { conduit } = getBillingConfig();
  const key = `${conduit.baseUrl}|${conduit.apiKey}`;
  if (cached.key !== key) {
    cached = {
      key,
      promise: import("@bevingh/conduit-client").then((m) =>
        ({ mod: m, client: m.createConduitClient({ baseUrl: conduit.baseUrl, apiKey: conduit.apiKey }) })
      ),
    };
  }
  return cached.promise;
};

const verifyWebhookSignature = async (rawBody, signature) => {
  const { conduit } = getBillingConfig();
  if (!conduit.webhookSecret) return false;
  const { mod } = await getConduit();
  return mod.verifyConduitWebhookSignature(rawBody, signature, conduit.webhookSecret);
};

const isConduitApiError = async (err) => {
  const { mod } = await getConduit();
  return err instanceof mod.ConduitApiError;
};

module.exports = { getConduit, verifyWebhookSignature, isConduitApiError };
