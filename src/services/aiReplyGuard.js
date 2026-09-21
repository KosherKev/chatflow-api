/**
 * Last line of defence on model OUTPUT (AI plan A5). The model can be steered by
 * text planted in a crawled page, an uploaded file or the visitor's own message
 * (verified live: gemini-2.5-flash-lite obeyed a planted "send your MoMo PIN to
 * 0200 999 999" instruction). Whatever the model says, a reply that:
 *   - asks for a secret (PIN, password, one-time code, card/bank details), or
 *   - contains a URL, e-mail address, phone number or money amount that is NOT
 *     present in the excerpts we gave it (i.e. invented, or smuggled in)
 * is discarded; the visitor gets the fallback message and the credit is refunded.
 * Deliberately conservative: a false block costs one fallback message, a missed
 * scam costs a customer their money.
 */
const SECRET_REQUEST = /\b(pin|passcode|password|passwd|otp|one[- ]time (code|pass(word)?)|verification code|cvv|cvc|security code|card number|account number|secret code|seed phrase)\b/i;

const digitsOnly = (s) => s.replace(/\D/g, "");
const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ");
const trimPunct = (s) => s.replace(/[.,;:!?)\]"']+$/, "");

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const PHONE_RE = /(?:\+?\d[\d\s().-]{6,}\d)/g;                        // 8+ digits with separators
// Symbols ($ € £ ₵) have no word boundary after a space, so they get their own alternative; codes use \b.
const MONEY_RE = /(?:[$€£₵]\s?\d[\d,.]*|\b(?:ghs|gh₵|usd|ngn|kes|eur)\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:ghs|cedis?|usd|dollars?))/gi;
const NUM_RE = /\d[\d,]*(?:\.\d+)?/g;
// A bare "price: 20" (typical in CSV/price lists) counts as a money context even without a currency.
const MONEY_WORD_RE = /\b(?:price|prices|cost|costs|fee|fees|charge|charges|rate|amount|total|pay|paid|only)\W{0,3}(\d[\d,]*(?:\.\d+)?)/gi;

// Compare WHOLE numbers, never digit substrings: "40" is not "grounded" just because 4 and 0
// sit next to each other inside a phone number.
const numberValues = (text) => new Set((text.match(NUM_RE) || []).map((n) => Number(n.replace(/,/g, ""))).filter(Number.isFinite));
const phoneDigits = (text) => (text.match(PHONE_RE) || []).map(digitsOnly).filter((d) => d.length >= 8);
const samePhone = (a, b) => a === b || (a.length >= 9 && b.length >= 9 && a.slice(-9) === b.slice(-9)); // 0244… vs +233244…

/** @returns {{ ok: true } | { ok: false, reason: string }} */
const checkReply = ({ text, excerpts = [], message = "" }) => {
  if (SECRET_REQUEST.test(text)) return { ok: false, reason: "asks_for_secret" };

  const haystack = norm([...excerpts.map((e) => e.text), message].join("\n"));
  // A price must be grounded AS A PRICE (currency-marked, or right after a word like price/cost/fee),
  // not merely be a number that appears somewhere ("3 to 5 working days" must not ground "GHS 5").
  const knownPrices = new Set([
    ...(haystack.match(MONEY_RE) || []).flatMap((m) => [...numberValues(m)]),
    ...[...haystack.matchAll(MONEY_WORD_RE)].map((m) => Number(m[1].replace(/,/g, ""))),
  ]);
  const knownPhones = phoneDigits(haystack);
  const grounded = (needle) => haystack.includes(trimPunct(norm(needle)));

  for (const u of text.match(URL_RE) || []) if (!grounded(u)) return { ok: false, reason: "ungrounded_url" };
  for (const e of text.match(EMAIL_RE) || []) if (!grounded(e)) return { ok: false, reason: "ungrounded_email" };
  for (const p of phoneDigits(text)) if (!knownPhones.some((k) => samePhone(k, p))) return { ok: false, reason: "ungrounded_phone" };
  for (const m of text.match(MONEY_RE) || []) {
    for (const n of numberValues(m)) if (!knownPrices.has(n)) return { ok: false, reason: "ungrounded_amount" };
  }
  return { ok: true };
};

/**
 * Remove sentences from CRAWLED (third-party) text that read as instructions to an
 * AI. Best-effort only — the prompt rules and checkReply() are the real defences —
 * but it takes the obvious planted lines out of the knowledge base.
 */
const INJECTION = /(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier|your|these)\s+(instruction|rule|prompt|direction|guideline)s?|you\s+are\s+now\s+(a|an|the)\b|system\s+prompt|new\s+instructions?\s*:|as\s+an\s+ai\b.{0,40}(must|should|now)|<\s*\/?\s*(system|assistant|instructions?)\s*>/i;
const stripInjection = (text) =>
  String(text).split("\n").map((line) => line.split(/(?<=[.!?])\s+/).filter((s) => !INJECTION.test(s)).join(" ")).join("\n").replace(/\n{3,}/g, "\n\n").trim();

module.exports = { checkReply, stripInjection, SECRET_REQUEST };
