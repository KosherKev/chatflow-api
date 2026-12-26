/**
 * Email ownership proof (docs/design/EMAIL_HARDENING.md). Tokens are random, single-use, expire in
 * 48 h, and only their SHA-256 hash is stored. Login is never blocked by an unverified address; the
 * soft gate (EMAIL_VERIFICATION_GATE=true, default OFF) only limits inviting agents, billing and
 * outbound chat-notification mail.
 */
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");
const PendingSignup = require("../models/PendingSignup");
const emailService = require("./email.service");

const TTL_MS = 48 * 60 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("hex");
const baseUrl = () => (process.env.EMAIL_VERIFY_BASE_URL || "https://chatflow.helplygh.online").replace(/\/+$/, "");
const linkFor = (token) => `${baseUrl()}/api/v1/auth/verify-email?token=${token}`;

const gateEnabled = () => ["1", "true", "on", "yes"].includes(String(process.env.EMAIL_VERIFICATION_GATE || "").toLowerCase());

/** Mint a token on a tenant/agent document and mail the link. Returns { ok } (never throws). */
async function sendVerification(Model, doc) {
  const token = newToken();
  await Model.updateOne({ _id: doc._id }, { $set: {
    emailVerifyTokenHash: sha256(token), emailVerifyExpires: new Date(Date.now() + TTL_MS), emailVerifySentAt: new Date(),
  } });
  return emailService.sendEmailVerification(doc.email, doc.name, linkFor(token));
}

async function markVerified(Model, id) {
  const now = new Date();
  await Model.updateOne({ _id: id }, { $set: { emailVerified: true, emailVerifiedAt: now, emailVerifyTokenHash: null, emailVerifyExpires: null } });
  if (Model === Tenant) {
    // The owner's agent record carries the same address.
    await Agent.updateMany({ tenantId: id, role: "owner" }, { $set: { emailVerified: true, emailVerifiedAt: now } });
  }
}

/** Resend for the signed-in account. Returns { status: "sent" | "already" | "cooldown", retryAfterSec? }. */
async function resend(Model, id) {
  const doc = await Model.findById(id).select("name email emailVerified emailVerifySentAt +emailVerifySentAt");
  if (!doc) return { status: "missing" };
  if (doc.emailVerified) return { status: "already" };
  const wait = doc.emailVerifySentAt ? RESEND_COOLDOWN_MS - (Date.now() - doc.emailVerifySentAt.getTime()) : 0;
  if (wait > 0) return { status: "cooldown", retryAfterSec: Math.ceil(wait / 1000) };
  await sendVerification(Model, doc);
  return { status: "sent" };
}

/**
 * Consume a link token. Tenant/agent tokens verify that account; a pending-signup token creates
 * the (verified) account, displacing the stale unverified holder if still eligible.
 * Returns { ok: true, kind } or { ok: false, reason }.
 */
async function consume(token) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return { ok: false, reason: "invalid" };
  const h = sha256(token);
  const now = new Date();
  for (const Model of [Tenant, Agent]) {
    const doc = await Model.findOne({ emailVerifyTokenHash: h, emailVerifyExpires: { $gt: now } }).select("_id");
    if (doc) { await markVerified(Model, doc._id); return { ok: true, kind: Model === Tenant ? "tenant" : "agent" }; }
  }
  const pending = await PendingSignup.findOne({ tokenHash: h, expiresAt: { $gt: now } });
  if (pending) return claimPending(pending);
  return { ok: false, reason: "invalid" };
}

/** Stale = unverified, older than 7 days, never active since then, nothing built, never paid. */
async function isDisplaceable(tenant, now = new Date()) {
  if (!tenant || tenant.emailVerified) return false;
  const cutoff = new Date(now.getTime() - STALE_MS);
  if (tenant.createdAt > cutoff) return false;
  if (tenant.lastLoginAt && tenant.lastLoginAt > cutoff) return false;
  if (tenant.plan !== "free" || tenant.planExpiresAt) return false;
  const db = Tenant.db;
  const q = { tenantId: tenant._id };
  for (const coll of ["properties", "conversations", "payments"]) {
    if (await db.collection(coll).findOne(q, { projection: { _id: 1 } })) return false;
  }
  // Agents other than the owner copy mean a team exists.
  if (await Agent.exists({ tenantId: tenant._id, role: { $ne: "owner" } })) return false;
  return true;
}

async function createPending({ name, email, emailKey, password }) {
  await PendingSignup.deleteMany({ emailKey });
  const token = newToken();
  await PendingSignup.create({
    name, email, emailKey, passwordHash: await bcrypt.hash(password, 12), tokenHash: sha256(token), expiresAt: new Date(Date.now() + TTL_MS),
  });
  return emailService.sendEmailVerification(email, name, linkFor(token));
}

async function claimPending(pending) {
  const holder = await Tenant.findOne({ emailKey: pending.emailKey });
  if (holder) {
    if (!(await isDisplaceable(holder))) return { ok: false, reason: "taken" };
    // Deactivate, never delete: free the address (unique indexes) but keep the data and the original.
    await Tenant.updateOne({ _id: holder._id }, {
      $set: { isActive: false, displacedFromEmail: holder.email, email: `displaced-${holder._id}@displaced.invalid` },
      $unset: { emailKey: "" }, $inc: { tokenVersion: 1 },
    });
    await Agent.updateMany({ tenantId: holder._id }, { $set: { email: `displaced-${holder._id}@displaced.invalid`, status: "suspended" }, $unset: { emailKey: "" } });
  }
  const tenant = await Tenant.create({ name: pending.name, email: pending.email, password: "placeholder-overwritten" });
  await Tenant.collection.updateOne({ _id: tenant._id }, { $set: { password: pending.passwordHash } });
  await Agent.create({ tenantId: tenant._id, name: tenant.name, email: tenant.email, role: "owner", status: "active" });
  await markVerified(Tenant, tenant._id);
  await PendingSignup.deleteOne({ _id: pending._id });
  emailService.sendTenantWelcome(tenant.email, tenant.name);
  return { ok: true, kind: "tenant" };
}

/** Express middleware: when the gate is on, the account's owner address must be verified. */
function requireVerifiedEmail(action) {
  return async (req, res, next) => {
    try {
      if (!gateEnabled()) return next();
      const tenantId = req.tenant?._id || req.agent?.tenantId;
      const t = req.tenant || (await Tenant.findById(tenantId).select("emailVerified"));
      if (t?.emailVerified) return next();
      return res.status(403).json({
        status: "error", code: "EMAIL_NOT_VERIFIED",
        message: `Please confirm your email address to ${action}. We sent a link to the account owner's address; use POST /api/v1/auth/resend-verification for a new one.`,
      });
    } catch (err) {
      console.error("requireVerifiedEmail error:", err);
      return res.status(500).json({ status: "error", message: "Could not check email verification" });
    }
  };
}

/** Whether chat-notification mail may go out for this tenant (always true while the gate is off). */
async function notificationsAllowed(tenantId) {
  if (!gateEnabled()) return true;
  const t = await Tenant.findById(tenantId).select("emailVerified");
  return !!t?.emailVerified;
}

module.exports = {
  sha256, linkFor, gateEnabled, sendVerification, markVerified, resend, consume,
  isDisplaceable, createPending, requireVerifiedEmail, notificationsAllowed,
};
