const { validationResult } = require("express-validator");
const Property = require("../models/Property");
const { success, created, error, badRequest, notFound, forbidden } = require("../utils/apiResponse");

// helper — resolve tenantId from either tenant or agent on req
const resolveTenantId = (req) => (req.tenant?._id || req.agent?.tenantId).toString();

// ─── List Properties ──────────────────────────────────────────────────────────

const listProperties = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const properties = await Property.find({ tenantId, isActive: true }).sort({ createdAt: -1 });
    return success(res, { properties, count: properties.length });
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
    const property = await Property.findOne({ _id: req.params.propertyId, tenantId });
    if (!property) return notFound(res, "Property not found");
    return success(res, { property });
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
    const plan = req.tenant?.plan || "free";

    const property = await Property.findOne({ _id: req.params.propertyId, tenantId });
    if (!property) return notFound(res, "Property not found");

    const { name, domain, settings } = req.body;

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
    return success(res, { property }, "Property updated successfully");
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
  window.ChatFlowConfig = {
    widgetId: "${property.widgetId}"
    // Optional: pre-identify your logged-in users
    // visitor: {
    //   name: "John Doe",
    //   email: "john@example.com"
    // }
  };
</script>
<script src="${apiUrl}/widget/chatflow.js" async></script>
<!-- End ChatFlow Widget -->`;

    const snippetJS = `// ChatFlow Widget — JS framework / SPA usage
window.ChatFlowConfig = {
  widgetId: "${property.widgetId}"
};
const s = document.createElement("script");
s.src = "${apiUrl}/widget/chatflow.js";
s.async = true;
document.head.appendChild(s);`;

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
