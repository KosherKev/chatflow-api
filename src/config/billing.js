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
 *   AI_CREDIT_PACKS          JSON array of AI credit packs (A6), integer pesewas, e.g.
 *                            [{"id":"starter","name":"Starter","credits":200,"pricePesewas":1000}]
 *                            Pack sizes and prices are a business decision: never hardcoded.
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

const PACK_ID = /^[a-z0-9_-]{1,32}$/;

const parsePacks = () => {
  const raw = process.env.AI_CREDIT_PACKS;
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("AI_CREDIT_PACKS is not valid JSON — credit purchase disabled");
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.error("AI_CREDIT_PACKS must be a JSON array — credit purchase disabled");
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const p of parsed) {
    const ok =
      p && typeof p.id === "string" && PACK_ID.test(p.id) && !seen.has(p.id) &&
      Number.isInteger(p.credits) && p.credits > 0 && p.credits <= 100000 &&
      Number.isInteger(p.pricePesewas) && p.pricePesewas > 0;
    if (!ok) {
      console.error(`AI_CREDIT_PACKS: ignoring invalid or duplicate entry ${JSON.stringify(p?.id ?? null)}`);
      continue;
    }
    seen.add(p.id);
    out.push({ id: p.id, name: String(p.name || p.id).slice(0, 60), credits: p.credits, amountPesewas: p.pricePesewas });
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
  const packs = parsePacks();
  const conduitReady = !!conduit.baseUrl && !!conduit.apiKey && !!conduit.webhookSecret;
  return {
    prices,
    packs,
    aiCreditsReady: packs.length > 0 && conduitReady,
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
