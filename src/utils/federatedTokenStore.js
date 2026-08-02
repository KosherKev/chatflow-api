const crypto = require("crypto");

// Single-use, short-TTL opaque codes for the Texify <-> ChatFlow federated
// login handoff. In-memory is an accepted tradeoff here (a restart wipes any
// unredeemed code, forcing the user to retry the handoff) — this mirrors
// Texify's own idempotency middleware (src/utils/idempotency.js), which
// already accepts the same tradeoff for a similar short-TTL use case. There
// was no existing internal/short-TTL store precedent in chatflow-api's
// src/middleware/ to reuse, so this is a new, narrowly-scoped store.
const TTL_MS = 2 * 60 * 1000; // 2 minutes, per spec

class FederatedTokenStore {
  constructor() {
    this.codes = new Map(); // code -> { id, type, expiresAt }
    const timer = setInterval(() => this.cleanup(), 60 * 1000);
    if (timer.unref) timer.unref();
  }

  /**
   * Issues a new single-use code for the given account (Tenant or Agent id).
   * Never log the returned code.
   */
  issue(id, type) {
    const code = crypto.randomBytes(32).toString("hex");
    this.codes.set(code, { id, type, expiresAt: Date.now() + TTL_MS });
    return code;
  }

  /**
   * Validates and atomically consumes a code. Node's single-threaded event
   * loop means there's no await between the lookup and the delete below, so
   * two concurrent redeem() calls for the same code cannot both succeed.
   * Returns { id, type } if the code was valid and unused, otherwise null.
   */
  redeem(code) {
    if (!code) return null;
    const entry = this.codes.get(code);
    if (!entry) return null;

    // Single-use: delete immediately regardless of outcome below, so a
    // replayed/racing request against the same code always finds nothing.
    this.codes.delete(code);

    if (Date.now() > entry.expiresAt) return null;

    return { id: entry.id, type: entry.type };
  }

  cleanup() {
    const now = Date.now();
    for (const [code, entry] of this.codes.entries()) {
      if (now > entry.expiresAt) this.codes.delete(code);
    }
  }
}

module.exports = new FederatedTokenStore();
