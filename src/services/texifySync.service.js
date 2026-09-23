const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");

// Fire-and-forget push of a tenant's full agent roster to Texify, so its
// mirrored Organization stays in sync after the initial link (created either
// by Texify's "Create my ChatFlow account" flow or a ChatFlow user signing
// into Texify with their ChatFlow credentials — both call
// POST /internal/texify-link-established, which is what sets
// `Tenant.texifyLinked`, the only thing this function is gated on). Never
// throws — every caller is expected to call this without awaiting, or to
// swallow its rejection; a Texify outage must never affect ChatFlow's own
// agent invite/remove/role-change response.
async function pushAgentRoster(tenantId) {
  try {
    const tenant = await Tenant.findById(tenantId).select("name email texifyLinked");
    if (!tenant || !tenant.texifyLinked) return;

    const apiUrl = process.env.TEXIFY_API_URL;
    const secret = process.env.INTERNAL_API_SECRET;
    if (!apiUrl || !secret) {
      console.warn("[TEXIFY_SYNC]","TEXIFY_API_URL/INTERNAL_API_SECRET not set — skipping roster push", { tenantId });
      return;
    }

    const agents = await Agent.find({ tenantId }).select("name email role status");

    const res = await fetch(`${apiUrl.replace(/\/$/, "")}/api/v1/internal/chatflow/sync-org`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": secret },
      body: JSON.stringify({
        ownerEmail: tenant.email,
        ownerName: tenant.name,
        agents: agents.map((a) => ({ name: a.name, email: a.email, role: a.role, status: a.status })),
      }),
    });
    if (!res.ok) {
      console.error("[TEXIFY_SYNC]","Texify sync-org call failed", { tenantId, status: res.status });
    }
  } catch (err) {
    console.error("[TEXIFY_SYNC]","Texify sync-org call errored", { tenantId, message: err.message });
  }
}

module.exports = { pushAgentRoster };
