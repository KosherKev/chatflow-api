const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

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
    // Set once Texify has successfully established (or re-confirmed) a
    // federated link for this tenant — either by creating/linking the
    // ChatFlow account, or by any of its agents signing into Texify with
    // their ChatFlow credentials. Gates whether agent add/remove/role-change
    // pushes a roster update to Texify (texifySync.service.js) — never
    // written by anything except POST /internal/texify-link-established.
    texifyLinked: {
      type: Boolean,
      default: false,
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

// Hash password before saving
tenantSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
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
  // What clients should actually gate UI on (expiry + grace applied), so a
  // lapsed tenant doesn't look Pro until a background job catches up.
  const ent = require("../services/entitlement.service");
  obj.effectivePlan = ent.effectivePlan(this);
  obj.proEndsAt = ent.proEndsAt(this);
  return obj;
};

const Tenant = mongoose.model("Tenant", tenantSchema);
module.exports = Tenant;
