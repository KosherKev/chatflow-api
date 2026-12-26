const mongoose = require("mongoose");

/**
 * A signup for an address currently held by a STALE UNVERIFIED account (see
 * services/emailVerification.service.js `isDisplaceable`). Nothing is created or displaced until
 * the signer confirms the mailbox: the confirm link turns this into a real, verified tenant.
 * Only a hash of the token and a bcrypt hash of the password are kept. Expires with the link.
 */
const pendingSignupSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  emailKey: { type: String, required: true, index: true },
  passwordHash: { type: String, required: true },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
}, { timestamps: true });

module.exports = mongoose.model("PendingSignup", pendingSignupSchema);
