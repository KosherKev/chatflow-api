const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { canonicalEmail } = require("../utils/email");

const agentSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
    },
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
    },
    email: {
      type: String,
      required: [true, "Email is required"],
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
    password: {
      type: String,
      minlength: 8,
      select: false,
      default: null,
    },
    role: {
      type: String,
      enum: ["owner", "admin", "agent"],
      default: "agent",
    },
    avatar: {
      type: String,
      default: null,
    },
    // Cloudinary public_id for `avatar`, so replacing/removing it can clean up
    // the old asset. Internal bookkeeping only — never returned by default.
    avatarPublicId: {
      type: String,
      default: null,
      select: false,
    },
    isOnline: {
      type: Boolean,
      default: false,
    },
    lastSeen: {
      type: Date,
      default: null,
    },
    // Invite flow: agent is created with status pending until they accept
    status: {
      type: String,
      enum: ["active", "pending", "suspended"],
      default: "pending",
    },
    // For invite acceptance flow
    inviteToken: {
      type: String,
      default: null,
      select: false,
    },
    inviteExpires: {
      type: Date,
      default: null,
      select: false,
    },
    // For password reset flow (same as Tenant). These were missing, so Mongoose's
    // strict mode silently dropped forgot-password's write and agents could never
    // reset their password.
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
    // Properties this agent may be ASSIGNED conversations for (audit F-22,
    // Pro plan). Empty = all properties. They can still view every property's
    // conversations; see services/agentScope.service.js.
    propertyIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "Property" }],
      default: [],
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
    // FCM device token for push notifications (mobile app).
    // Stored as an array so one agent can be logged in on multiple devices.
    // Each entry: { token: string, platform: "android"|"ios", updatedAt: Date }
    fcmTokens: {
      type: [
        {
          token:     { type: String, required: true },
          platform:  { type: String, enum: ["android", "ios", "web"], default: "android" },
          updatedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
      select: false, // never returned in normal queries — fetched explicitly when needed
    },
  },
  {
    timestamps: true,
  }
);

// Compound index: email must be unique per tenant
agentSchema.index({ email: 1, tenantId: 1 }, { unique: true });

agentSchema.index({ tenantId: 1, emailKey: 1 }, { unique: true, partialFilterExpression: { emailKey: { $type: "string" } } });

// Keep emailKey in step with email (new rows and address changes).
agentSchema.pre("validate", function () {
  if (this.isNew || this.isModified("email")) this.emailKey = canonicalEmail(this.email) || undefined;
});

agentSchema.pre("save", async function () {
  if (!this.isModified("password") || !this.password) return;
  this.password = await bcrypt.hash(this.password, 12);
});

agentSchema.methods.comparePassword = async function (candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

agentSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.tokenVersion;
  delete obj.inviteToken;
  delete obj.inviteExpires;
  delete obj.passwordResetToken;
  delete obj.passwordResetExpires;
  delete obj.emailVerifyTokenHash;
  delete obj.emailVerifyExpires;
  delete obj.emailVerifySentAt;
  delete obj.fcmTokens; // never expose device tokens to clients
  return obj;
};

const Agent = mongoose.model("Agent", agentSchema);
module.exports = Agent;
