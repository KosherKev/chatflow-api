const Payment = require("../models/Payment");
const billing = require("../services/billing.service");
const { verifyWebhookSignature } = require("../services/conduit.service");

/**
 * POST /api/v1/webhooks/conduit — mounted with express.raw() BEFORE
 * express.json(), because the HMAC is over the exact wire bytes.
 *
 * Verified-but-uninteresting events (unknown ref, already applied, other event
 * types) return 200 so Conduit doesn't retry them forever; only a bad
 * signature is rejected.
 */
const handleConduitWebhook = async (req, res) => {
  try {
    const raw = req.body;
    if (!Buffer.isBuffer(raw) || raw.length === 0) return res.status(400).json({ status: "error", message: "Empty body" });

    const ok = await verifyWebhookSignature(raw, req.headers["x-conduit-signature"]);
    if (!ok) {
      console.warn("conduit webhook: rejected — invalid signature");
      return res.status(401).json({ status: "error", message: "Invalid signature" });
    }

    let event;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({ status: "error", message: "Invalid JSON" });
    }

    if (event.event !== "payment.completed" && event.event !== "payment.failed") {
      return res.status(200).json({ status: "success", ignored: true });
    }

    const payment = event.ref ? await Payment.findOne({ conduitRef: String(event.ref) }) : null;
    if (!payment) {
      console.warn(`conduit webhook: no payment for ref ${event.ref} (event=${event.event})`);
      return res.status(200).json({ status: "success", ignored: true });
    }

    const result = await billing.handleOutcome(payment, {
      status: event.event === "payment.completed" ? "completed" : "failed",
      amount: event.amount,
      currency: event.currency,
    });
    // This route is mounted before the request logger (raw body needed for the
    // HMAC), so it must log for itself. Never log the payload: it carries the
    // payer's full phone number and provider metadata.
    console.log(
      `conduit webhook: event=${event.event} ref=${event.ref} applied=${!!result.applied} ` +
      `status=${result.payment?.status}${result.mismatch ? " MISMATCH" : ""}`
    );
    return res.status(200).json({ status: "success", applied: !!result.applied });
  } catch (err) {
    // 500 → Conduit retries, which is what we want for a transient failure.
    console.error("conduit webhook error:", err);
    return res.status(500).json({ status: "error", message: "Webhook processing failed" });
  }
};

module.exports = { handleConduitWebhook };
