/**
 * Shared email normalisation (see docs/design/EMAIL_HARDENING.md). Replaces express-validator's
 * `.normalizeEmail()`, whose defaults rewrite non-Gmail addresses.
 *
 *   canonicalEmail(raw)  the key two addresses are compared by: trimmed, lower-cased and, for
 *                        Gmail only, with dots and `+tag` removed and googlemail.com -> gmail.com.
 *   legacyNormalize(raw) exactly what the validators do today (kept so the collision script and the
 *                        migration can tell which stored values would change).
 *
 * Gmail is the only provider whose dots and plus-tags are guaranteed to reach the same mailbox.
 * The validator defaults also strip Yahoo "-tag", Outlook/iCloud "+tag" and rewrite Yandex domains;
 * on Yahoo that maps john-smith@yahoo.com to john@yahoo.com, a different mailbox.
 */
const validator = require("validator");

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

function splitAddress(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at < 1 || at === s.length - 1 || /\s/.test(s)) return null;
  return { local: s.slice(0, at), domain: s.slice(at + 1) };
}

/** Lower-cased, trimmed address as it should be stored and mailed to. Null if not an address. */
function storedEmail(raw) {
  const p = splitAddress(raw);
  return p ? `${p.local}@${p.domain}` : null;
}

/** Comparison key. Two addresses are "the same person" iff their keys are equal. Null if invalid. */
function canonicalEmail(raw) {
  const p = splitAddress(raw);
  if (!p) return null;
  let { local, domain } = p;
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.split("+")[0].replace(/\./g, "");
    domain = "gmail.com";
    if (!local) return null;
  }
  return `${local}@${domain}`;
}

/** What `body("email").normalizeEmail()` produces today (false/null if the validator rejects it). */
function legacyNormalize(raw) {
  if (typeof raw !== "string") return null;
  return validator.normalizeEmail(raw) || null;
}

/** Masked form safe to print: first char of the local part and the domain's first char + TLD. */
function maskEmail(raw) {
  const p = splitAddress(raw);
  if (!p) return "(invalid)";
  const tld = p.domain.includes(".") ? p.domain.slice(p.domain.lastIndexOf(".")) : "";
  return `${p.local[0]}***@${p.domain[0]}***${tld}`;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Mongo filter for "the account(s) this address refers to", usable before/without an `emailKey`
 * column. Matches the address as typed (lower-cased), the `emailKey` column, the canonical key, and, for Gmail, any dotted / +tagged / googlemail spelling of the same
 * mailbox. So every row stored under any past rule is still found. Never matches a different
 * mailbox on a non-Gmail provider (Yahoo "john-smith" stays distinct from "john").
 * Returns null for an invalid address (callers treat that as "no account").
 */
function emailFilter(raw) {
  const stored = storedEmail(raw);
  const key = canonicalEmail(raw);
  if (!stored || !key) return null;
  const exact = [...new Set([stored, key])];
  const clauses = [{ email: { $in: exact } }, { emailKey: key }];
  if (key.endsWith("@gmail.com")) {
    const local = key.slice(0, -"@gmail.com".length);
    const body = [...local].map(escapeRe).join("\\.*");
    clauses.push({ email: { $regex: `^${body}(\\+[^@]*)?@(gmail|googlemail)\\.com$` } });
  }
  return { $or: clauses };
}

module.exports = { storedEmail, canonicalEmail, legacyNormalize, maskEmail, emailFilter };
