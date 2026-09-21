/**
 * Billing configuration (Pass 3 / Phase 3.2, PAYMENTS_PLAN.md §3/§6).
 *
 * Prices are NEVER hardcoded: the Pro price list comes from the environment so
 * the real numbers are set at deploy time, and billing stays disabled (503)
 * until they and the Conduit credentials are configured.
 *
 *   BILLING_PRICES_PESEWAS   JSON, integer pesewas per term, e.g.
 *                            {"1m":9900,"3m":26900,"12m":99900}   (1m/3m/12m only)
 *   BILLING_CURRENCY         default "GHS"
 *   CONDUIT_BASE_URL         Conduit origin
 *   CONDUIT_API_KEY          sk_test_… / sk_live_… (prefix picks the environment)
 *   CONDUIT_WEBHOOK_SECRET   product webhook secret (NOT the API key)
 *   BILLING_CALLBACK_URL     where Paystack redirects after card checkout (card only)
 *   BILLING_PAYMENT_TYPE     optional Conduit paymentType slug
 */
const TERM_MONTHS = { "1m": 1, "3m": 3, "12m": 12 };

const parsePrices = () => {
  const raw = process.env.BILLING_PRICES_PESEWAS;
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("BILLING_PRICES_PESEWAS is not valid JSON — billing disabled");
    return {};
  }
  const out = {};
  for (const [term, value] of Object.entries(parsed || {})) {
    if (TERM_MONTHS[term] && Number.isInteger(value) && value > 0) out[term] = value;
    else console.error(`BILLING_PRICES_PESEWAS: ignoring invalid entry ${term}=${value}`);
  }
  return out;
};

const getBillingConfig = () => {
  const prices = parsePrices();
  const conduit = {
    baseUrl: process.env.CONDUIT_BASE_URL,
    apiKey: process.env.CONDUIT_API_KEY,
    webhookSecret: process.env.CONDUIT_WEBHOOK_SECRET,
  };
  return {
    prices,
    currency: process.env.BILLING_CURRENCY || "GHS",
    conduit,
    callbackUrl: process.env.BILLING_CALLBACK_URL || null,
    paymentType: process.env.BILLING_PAYMENT_TYPE || undefined,
    ready:
      Object.keys(prices).length > 0 &&
      !!conduit.baseUrl && !!conduit.apiKey && !!conduit.webhookSecret,
  };
};

module.exports = { getBillingConfig, TERM_MONTHS };
