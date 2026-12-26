const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { canonicalEmail } = require("../utils/email");

const tenantSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      lowercase: true,
      trim: true,
    },
    // Canonical comparison key (utils/email canonicalEmail). Unique via a PARTIAL index so rows
    // that predate it (no key yet) never collide; set automatically on create / email change and
    // by scripts/backfill-email-keys.js for existing rows.
    emailKey: { type: String, default: undefined },
    // Proof the owner of the mailbox clicked a link we sent (or reset a password / accepted an
    // invite, both of which also prove it). Existing accounts are backfilled as false; a false
    // value never blocks login, only the soft gate (EMAIL_VERIFICATION_GATE, services/emailVerification).
    emailVerified: { type: Boolean, default: false },
    emailVerifiedAt: { type: Date, default: null },
    // Verification link: only a SHA-256 hash of the token is stored.
    emailVerifyTokenHash: { type: String, default: null, select: false },
    emailVerifyExpires: { type: Date, default: null, select: false },
    emailVerifySentAt: { type: Date, default: null, select: false },
    // Last password login (activity signal for the 7-day displacement rule) and, if this account
    // was displaced by a verified signup, the address it held (kept for support; email is rewritten).
    lastLoginAt: { type: Date, default: null },
    displacedFromEmail: { type: String, default: null },
    password: {
      type: String,
      required: [true, "Password is required"],
      minlength: 8,
      select: false, // never returned in queries by default
    },
    plan: {
      type: String,
      enum: ["free", "pro"],
      default: "free",
    },
    planExpiresAt: {
      type: Date,
      default: null,
    },
    // Expiry/renewal reminder bookkeeping (Phase 3.3). `reminderRank` is the
    // highest notice already sent FOR the expiry in `reminderForExpiry`; when the
    // plan is renewed the expiry changes, so the stages start over automatically.
    // Prepaid AI auto-reply credits (1 per AI answer). Written ONLY by aiCredits.service.
    aiReplyCredits: { type: Number, default: 0, min: 0 },
    billing: {
      reminderRank: { type: Number, default: 0 },
      reminderForExpiry: { type: Date, default: null },
      // AI credit purchases (A6): size of the last purchased pack (the 20% low-balance
      // threshold is derived from it) and the highest low-balance notice already sent
      // since the last top-up (0 none, 1 low, 2 out of credits). Written by aiCredits.service.
      aiPackSize: { type: Number, default: 0 },
      aiNoticeRank: { type: Number, default: 0 },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    avatar: {
      type: String,
      default: null,
    },
    // Cloudinary public_id for `avatar`. Internal bookkeeping only.
    avatarPublicId: {
      type: String,
      default: null,
      select: false,
    },
    // Incremented on logout or password change to invalidate refresh tokens
    tokenVersion: {
      type: Number,
      default: 0,
    },
    // For password reset flow
    passwordResetToken: {
      type: String,
      default: null,
      select: false,
    },
    passwordResetExpires: {
      type: Date,
      default: null,
      select: false,
    },
  },
  {
    timestamps: true,
  }
);

tenantSchema.index({ emailKey: 1 }, { unique: true, partialFilterExpression: { emailKey: { $type: "string" } } });

// Keep emailKey in step with email (new rows and address changes).
tenantSchema.pre("validate", function () {
  if (this.isNew || this.isModified("email")) this.emailKey = canonicalEmail(this.email) || undefined;
});

// Hash password before saving
tenantSchema.pre("save", async function () {
  if (!this.isModified("password")) return;
  this.password = await bcrypt.hash(this.password, 12);
});

// Instance method: compare passwords
tenantSchema.methods.comparePassword = async function (candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

// Instance method: safe profile (strips sensitive fields)
tenantSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.tokenVersion;
  delete obj.passwordResetToken;
  delete obj.passwordResetExpires;
  delete obj.emailVerifyTokenHash;
  delete obj.emailVerifyExpires;
  delete obj.emailVerifySentAt;
  // What clients should actually gate UI on (expiry + grace applied), so a
  // lapsed tenant doesn't look Pro until a background job catches up.
  const ent = require("../services/entitlement.service");
  obj.effectivePlan = ent.effectivePlan(this);
  obj.proEndsAt = ent.proEndsAt(this);
  return obj;
};

const Tenant = mongoose.model("Tenant", tenantSchema);
module.exports = Tenant;
