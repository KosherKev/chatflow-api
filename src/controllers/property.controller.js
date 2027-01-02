const { normalizeAllowedEntry, MAX_ALLOWED_DOMAINS } = require("../utils/visitorSecurity");
const { validationResult } = require("express-validator");
const Property = require("../models/Property");
const { success, created, error, badRequest, notFound, forbidden } = require("../utils/apiResponse");
const { getEffectivePlanForRequest } = require("../services/entitlement.service");
const inlet = require("../services/inlet.service");
const helply = require("../services/helply.service");
const contentSync = require("../services/helplyContentSync.service");

// helper — resolve tenantId from either tenant or agent on req
const resolveTenantId = (req) => (req.tenant?._id || req.agent?.tenantId).toString();

// ─── List Properties ──────────────────────────────────────────────────────────

const listProperties = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const properties = await Property.find({ tenantId, isActive: true })
      .select("_id tenantId name domain widgetId isActive settings createdAt updatedAt")
      .sort({ createdAt: -1 })
      .lean();
    // Prune settings to essential keys used by app/widget
    const pruned = properties.map((p) => ({
      _id:        p._id,
      tenantId:   p.tenantId,
      name:       p.name,
      domain:     p.domain,
      widgetId:   p.widgetId,
      isActive:   p.isActive,
      createdAt:  p.createdAt,
      updatedAt:  p.updatedAt,
      settings: {
        welcomeMessage:           p.settings?.welcomeMessage ?? "",
        color:                    p.settings?.color ?? "#6366f1",
        position:                 p.settings?.position ?? "bottom-right",
        domainRestrictionEnabled: p.settings?.domainRestrictionEnabled ?? false,
        allowedDomains:           p.settings?.allowedDomains ?? [],
        offlineMessage:           p.settings?.offlineMessage ?? "",
        showBranding:             p.settings?.showBranding ?? true,
        logoUrl:                  p.settings?.logoUrl ?? null,
        fontFamily:               p.settings?.fontFamily ?? "system",
        bubbleIcon:               p.settings?.bubbleIcon ?? "chat",
        autoResponse: p.settings?.autoResponse?.enabled ? {
          enabled: true,
          message: p.settings.autoResponse.message,
        } : null,
        operatingHours: p.settings?.operatingHours?.enabled ? {
          enabled:  true,
          timezone: p.settings.operatingHours.timezone,
          schedule: p.settings.operatingHours.schedule,
        } : null,
        // Unlike autoResponse/operatingHours above, always included (not
        // pruned to null when off): the app's toggle and fallback-message
        // editor both need the current value even while disabled.
        aiAutoReply: {
          enabled: p.settings?.aiAutoReply?.enabled ?? false,
          fallbackMessage:
            p.settings?.aiAutoReply?.fallbackMessage ??
            "Thanks for your message! A team member will get back to you as soon as they're online.",
        },
        helply: helply.publicSettings(p),
      },
    }));
    return success(res, { properties: pruned, count: pruned.length });
  } catch (err) {
    console.error("listProperties error:", err);
    return error(res);
  }
};

// ─── Create Property ──────────────────────────────────────────────────────────

const createProperty = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const tenantId = resolveTenantId(req);
    const { name, domain } = req.body;

    const property = await Property.create({ tenantId, name, domain: domain || null });
    return created(res, { property }, "Property created successfully");
  } catch (err) {
    console.error("createProperty error:", err);
    return error(res);
  }
};

// ─── Get Property ─────────────────────────────────────────────────────────────

const getProperty = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const property = await Property.findOne({ _id: req.params.propertyId, tenantId })
      .select("_id tenantId name domain widgetId isActive settings createdAt updatedAt")
      .lean();
    if (!property) return notFound(res, "Property not found");
    // Return full settings needed by detail screen but omit internal mongoose props
    const p = {
      _id:        property._id,
      tenantId:   property.tenantId,
      name:       property.name,
      domain:     property.domain,
      widgetId:   property.widgetId,
      isActive:   property.isActive,
      createdAt:  property.createdAt,
      updatedAt:  property.updatedAt,
      settings:   { ...property.settings, helply: helply.publicSettings(property) },
    };
    return success(res, { property: p });
  } catch (err) {
    console.error("getProperty error:", err);
    return error(res);
  }
};

// ─── Update Property ──────────────────────────────────────────────────────────

const updateProperty = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const tenantId = resolveTenantId(req);
    // An admin agent's req has no req.tenant — resolve the plan from the
    // tenant record so admins on a Pro account aren't treated as Free.
    const plan = await getEffectivePlanForRequest(req);

    const property = await Property.findOne({ _id: req.params.propertyId, tenantId });
    if (!property) return notFound(res, "Property not found");

    const { name, domain, settings } = req.body;
    const syncWasOn = contentSync.wantsSync(property);

    if (name) property.name = name;
    if (domain !== undefined) property.domain = domain;

    if (settings) {
      // Basic settings — available to all plans
      if (settings.welcomeMessage !== undefined)
        property.settings.welcomeMessage = settings.welcomeMessage;
      if (settings.color !== undefined) property.settings.color = settings.color;
      if (settings.position !== undefined) property.settings.position = settings.position;
      if (settings.offlineMessage !== undefined)
        property.settings.offlineMessage = settings.offlineMessage;
      if (settings.showBranding !== undefined)
        property.settings.showBranding = settings.showBranding;

      // Widget appearance (audit F-19) — Pro only. Resetting to the default
      // is always allowed; setting a non-default value on Free is refused
      // with a clear reason rather than silently ignored.
      const appearance = { logoUrl: null, fontFamily: "system", bubbleIcon: "chat" };
      const wantsCustom = Object.keys(appearance).filter(
        (k) => settings[k] !== undefined && settings[k] !== "" && settings[k] !== null && settings[k] !== appearance[k]
      );
      if (wantsCustom.length && plan !== "pro") {
        return forbidden(
          res,
          `Widget customization (${wantsCustom.join(", ")}) requires a Pro plan. Upgrade to Pro to change your widget's logo, font, or icon.`
        );
      }
      if (settings.logoUrl !== undefined) property.settings.logoUrl = settings.logoUrl || null;
      if (settings.fontFamily !== undefined) property.settings.fontFamily = settings.fontFamily;
      if (settings.bubbleIcon !== undefined) property.settings.bubbleIcon = settings.bubbleIcon;

      // AI auto-reply (Pro): turning it ON needs Pro; turning it off and editing
      // the fallback wording never does (a lapsed tenant must be able to switch it off).
      if (settings.aiAutoReply) {
        if (settings.aiAutoReply.enabled === true && plan !== "pro") {
          return forbidden(res, "AI auto-reply requires a Pro plan.");
        }
        if (settings.aiAutoReply.enabled !== undefined) property.settings.aiAutoReply.enabled = settings.aiAutoReply.enabled;
        if (settings.aiAutoReply.fallbackMessage !== undefined) property.settings.aiAutoReply.fallbackMessage = settings.aiAutoReply.fallbackMessage;
      }

      // Helply (external AI): Pro only to turn on. The relay key is validated against
      // Helply, stored encrypted, and never returned (only a prefix).
      if (settings.helply) {
        const h = settings.helply;
        const prop = await Property.findById(property._id).select("+settings.helply.relayKeyEnc");
        if (h.enabled === true && plan !== "pro") return forbidden(res, "Helply AI replies require a Pro plan.");
        if (h.baseUrl !== undefined || h.relayKey !== undefined) {
          const baseUrl = helply.normalizeBaseUrl(h.baseUrl ?? property.settings.helply?.baseUrl);
          if (!baseUrl) return badRequest(res, "Helply base URL must be a valid https URL");
          const key = typeof h.relayKey === "string" && h.relayKey.trim() ? h.relayKey.trim() : null;
          const relayKey = key || (prop.settings.helply?.relayKeyEnc ? helply.decrypt(prop.settings.helply.relayKeyEnc) : null);
          if (!relayKey) return badRequest(res, "Helply relay key is required");
          if (key || h.baseUrl !== undefined) {
            const check = await helply.getConfig({ baseUrl, relayKey });
            if (!check.ok) {
              return badRequest(res, check.status === 401 ? "Helply rejected that relay key" : "Could not reach Helply at that URL");
            }
          }
          property.settings.helply.baseUrl = baseUrl;
          // A new address or key gets a fresh chance: forget an earlier "unavailable" / "key rejected".
          if ((key || h.baseUrl !== undefined) && property.settings.helply.syncStatus !== "syncing") property.settings.helply.syncStatus = "idle";
          if (key) {
            property.settings.helply.relayKeyEnc = helply.encrypt(key);
            property.settings.helply.relayKeyPrefix = key.slice(0, 12);
          }
        }
        if (h.enabled !== undefined) {
          if (h.enabled === true && !(property.settings.helply.baseUrl && (property.settings.helply.relayKeyEnc || prop.settings.helply?.relayKeyEnc))) {
            return badRequest(res, "Add a Helply base URL and relay key before turning it on");
          }
          property.settings.helply.enabled = !!h.enabled;
        }
        if (h.syncContent !== undefined) property.settings.helply.syncContent = !!h.syncContent;
      }

      // Extra allowed domains (Pro). Clearing the list is always allowed.
      if (settings.allowedDomains !== undefined) {
        const list = settings.allowedDomains;
        if (!Array.isArray(list)) return badRequest(res, "allowedDomains must be a list");
        if (list.length > MAX_ALLOWED_DOMAINS) return badRequest(res, `You can allow up to ${MAX_ALLOWED_DOMAINS} domains`);
        const cleaned = list.map(normalizeAllowedEntry);
        const bad = list.filter((_, i) => !cleaned[i]);
        if (bad.length) return badRequest(res, `Not a valid domain or wildcard: ${bad.map((b) => String(b).slice(0, 80)).join(", ")}`);
        if (cleaned.length && plan !== "pro") return forbidden(res, "Domain restriction requires a Pro plan.");
        property.settings.allowedDomains = [...new Set(cleaned)];
      }

      // Pro-only settings
      if (plan === "pro") {
        if (settings.domainRestrictionEnabled !== undefined)
          property.settings.domainRestrictionEnabled = settings.domainRestrictionEnabled;
        if (settings.operatingHours !== undefined)
          property.settings.operatingHours = {
            ...property.settings.operatingHours,
            ...settings.operatingHours,
          };
        if (settings.autoResponse !== undefined)
          property.settings.autoResponse = {
            ...property.settings.autoResponse,
            ...settings.autoResponse,
          };
      }
    }

    await property.save();
    // Helply first switched on (or content sync switched back on): send the content. Fire and forget.
    if (!syncWasOn && contentSync.wantsSync(property)) contentSync.trigger(property._id, "all");
    const out = property.toObject();
    out.settings.helply = helply.publicSettings(property);
    return success(res, { property: out }, "Property updated successfully");
  } catch (err) {
    console.error("updateProperty error:", err);
    return error(res);
  }
};

// ─── Delete Property (Soft) ───────────────────────────────────────────────────

const deleteProperty = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const property = await Property.findOne({ _id: req.params.propertyId, tenantId });
    if (!property) return notFound(res, "Property not found");

    property.isActive = false;
    await property.save();
    contentSync.purgeOnDelete(property._id); // clears Helply's copy of the content; never blocks or fails the delete
    inlet.audit({
      type: "admin_action", actorLabel: inlet.actorFromRequest(req), action: "property.deleted",
      targetType: "property", targetId: property._id,
      before: { name: property.name, isActive: true, tenantId: String(tenantId) }, after: { isActive: false },
    });

    return success(res, {}, "Property deleted successfully");
  } catch (err) {
    console.error("deleteProperty error:", err);
    return error(res);
  }
};

// ─── Get Snippet Code ────────────────────────────────────────────────────────

const getSnippet = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const property = await Property.findOne({ _id: req.params.propertyId, tenantId });
    if (!property) return notFound(res, "Property not found");

    const apiUrl = process.env.APP_URL || "http://localhost:3500";

    const snippetHTML = `<!-- ChatFlow Live Chat Widget -->
<script>
  window.ChatFlowConfig = { widgetId: "${property.widgetId}" };
</script>
<script src="${apiUrl}/widget/chatflow.js" crossorigin="anonymous" defer></script>
<!-- End ChatFlow Widget -->`;

    const snippetJS = `// ChatFlow Widget — paste before </body> or run after DOMContentLoaded
window.ChatFlowConfig = { widgetId: "${property.widgetId}" };
(function() {
  var s = document.createElement("script");
  s.src = "${apiUrl}/widget/chatflow.js";
  s.crossOrigin = "anonymous";
  s.defer = true;
  document.body.appendChild(s);
})();`;

    return success(res, {
      widgetId: property.widgetId,
      snippetHTML,
      snippetJS,
    }, "Snippet generated");
  } catch (err) {
    console.error("getSnippet error:", err);
    return error(res);
  }
};

module.exports = {
  listProperties,
  createProperty,
  getProperty,
  updateProperty,
  deleteProperty,
  getSnippet,
};
