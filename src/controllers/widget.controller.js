const { validationResult } = require("express-validator");
const Property   = require("../models/Property");
const Visitor    = require("../models/Visitor");
const Conversation = require("../models/Conversation");
const Message    = require("../models/Message");
const Agent      = require("../models/Agent");
const { getEffectivePlan } = require("../services/entitlement.service");
const { generateVisitorId } = require("../utils/generators");
const { generateVisitorToken } = require("../middleware/visitor.middleware");
const { success, error, notFound, badRequest, unauthorized } = require("../utils/apiResponse");
const emailService = require("../services/email.service");
const vs = require("../utils/visitorSecurity");

// ─── GET /widget/init/:widgetId ───────────────────────────────────────────────
// Called by the snippet on page load. Returns widget config + online status.

const initWidget = async (req, res) => {
  try {
    const { widgetId } = req.params;

    const property = await Property.findOne({ widgetId, isActive: true });
    if (!property) {
      return notFound(res, "Widget not found");
    }

    // Domain restriction (Pro): shared with /widget/visitor and the visitor socket.
    if (!(await vs.originPermitted(property, { origin: req.headers.origin, referer: req.headers.referer }))) {
      return unauthorized(res, "This widget is not authorized for this domain");
    }

    // Check if any agent is online for this tenant
    const onlineAgent = await Agent.findOne({
      tenantId: property.tenantId,
      isOnline: true,
      status: "active",
    });

    // Determine online/offline status considering operating hours (pro)
    const isOnline = !!onlineAgent;

    // Widget appearance + branding removal are Pro features (audit F-19).
    // Resolved at request time so a downgrade reverts the widget to defaults.
    const isPro = (await getEffectivePlan(property.tenantId)) === "pro";

    // Build the public config — only expose what the snippet needs
    return success(res, {
      widgetId: property.widgetId,
      propertyId: property._id,
      tenantId: property.tenantId,
      name: property.name,
      settings: {
        welcomeMessage: property.settings.welcomeMessage,
        offlineMessage: property.settings.offlineMessage,
        color: property.settings.color,
        position: property.settings.position,
        autoResponse: property.settings.autoResponse,
        // Only expose branding flag so the snippet knows whether to show it
        showBranding: isPro ? property.settings.showBranding !== false : true,
        logoUrl:    isPro ? property.settings.logoUrl || null : null,
        fontFamily: isPro ? property.settings.fontFamily || "system" : "system",
        bubbleIcon: isPro ? property.settings.bubbleIcon || "chat" : "chat",
      },
      isOnline,
    });
  } catch (err) {
    console.error("initWidget error:", err);
    return error(res);
  }
};

// ─── POST /widget/visitor ─────────────────────────────────────────────────────
// Called by snippet after init. Creates or resumes a visitor session.
// Returns a visitorToken the snippet uses for all subsequent authenticated calls.

// Visitor-supplied identity (audit F-20) goes straight into the Visitor
// document, so accept only short plain strings and a plausible email.
const { isPlaceholderName } = require("../utils/visitorLabel");
const sanitizeVisitorMetadata = (m) => {
  const out = {};
  if (!m || typeof m !== "object") return out;
  const str = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  let name = str(m.name, 100);
  if (isPlaceholderName(name)) name = null; // an embed's "Visitor" placeholder is never stored as a real name
  const email = str(m.email, 254);
  const phone = str(m.phone, 32);
  if (name) out.name = name;
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) out.email = email;
  if (phone) out.phone = phone;
  return out;
};

const registerVisitor = async (req, res) => {
  try {
    const { widgetId } = req.body || {};
    const metadata = sanitizeVisitorMetadata(req.body?.metadata);
    // Client-supplied fields are plain, bounded strings — never objects (operator
    // injection such as {"$ne":null}), never unbounded, never javascript: URLs.
    const browser = vs.cleanString(req.body?.browser, 300);
    const os = vs.cleanString(req.body?.os, 100);
    const currentPage = vs.cleanPageUrl(req.body?.currentPage);

    if (!vs.isWidgetId(widgetId)) return badRequest(res, "A valid widgetId is required");

    const property = await Property.findOne({ widgetId, isActive: true });
    if (!property) return notFound(res, "Widget not found");

    if (!(await vs.originPermitted(property, { origin: req.headers.origin, referer: req.headers.referer }))) {
      return unauthorized(res, "This widget is not authorized for this domain");
    }

    // A visitorId is NOT a credential. A session resumes only with the visitor
    // token this server signed for it (Authorization: Bearer …); the body's
    // visitorId is ignored. Anyone presenting only an id gets a brand-new visitor.
    let visitor = null;
    let isReturning = false;
    const proof = vs.readResumeProof(req);
    if (proof && proof.propertyId === property._id.toString()) {
      visitor = await Visitor.findOne({ visitorId: proof.visitorId, propertyId: property._id });
    }

    if (visitor) {
      isReturning = true;
      visitor.lastSeen = new Date();
      if (currentPage) visitor.currentPage = currentPage;
      if (browser)     visitor.browser = browser;
      if (os)          visitor.os = os;
      // Merge metadata if tenant pre-filled it (e.g. logged-in user)
      if (metadata.name)  visitor.metadata.name  = metadata.name;
      if (metadata.email) visitor.metadata.email = metadata.email;
      if (metadata.phone) visitor.metadata.phone = metadata.phone;
      await visitor.save();
    } else {
      // Creating rows is the abusable part of this public endpoint: limit it per IP
      // (resuming with a valid token is not counted).
      if (!(await vs.allowNewVisitor(req, res))) return; // 429 already sent
      // The server picks the id; a client can never choose (or squat) one.
      visitor = await Visitor.create({
        visitorId:  generateVisitorId(),
        propertyId: property._id,
        tenantId:   property.tenantId,
        metadata:   metadata,
        browser,
        os,
        currentPage,
      });
    }

    // Issue visitor token (30-day JWT)
    const visitorToken = generateVisitorToken(visitor.visitorId, property._id.toString());

    // Fetch any existing open/pending conversation for this visitor on this property
    const existingConversation = await Conversation.findOne({
      visitorId:  visitor._id,
      propertyId: property._id,
      status:     { $in: ["pending", "open"] },
    }).sort({ createdAt: -1 });

    return success(res, {
      visitor: {
        visitorId:   visitor.visitorId,
        metadata:    visitor.metadata,
        isReturning,
      },
      visitorToken,
      existingConversation: existingConversation
        ? {
            conversationId: existingConversation._id.toString(),
            status:         existingConversation.status,
            unreadByVisitor: existingConversation.unreadByVisitor,
          }
        : null,
    }, isReturning ? "Welcome back" : "Visitor session started");
  } catch (err) {
    console.error("registerVisitor error:", err);
    return error(res);
  }
};

// ─── GET /widget/conversations ────────────────────────────────────────────────
// Returns the visitor's conversation list (for the snippet to show history)

const getVisitorConversations = async (req, res) => {
  try {
    const { visitorId, propertyId } = req.visitor;

    // Resolve the Visitor document _id from the visitorId string
    const visitor = await Visitor.findOne({ visitorId, propertyId });
    if (!visitor) return notFound(res, "Visitor not found");

    const conversations = await Conversation.find({
      visitorId:  visitor._id,
      propertyId: visitor.propertyId,
    })
      .sort({ updatedAt: -1 })
      .limit(20);

    return success(res, {
      conversations,
      count: conversations.length,
    });
  } catch (err) {
    console.error("getVisitorConversations error:", err);
    return error(res);
  }
};

// ─── GET /widget/conversations/:conversationId/messages ───────────────────────
// Returns paginated messages for a conversation (visitor-side)

const getConversationMessages = async (req, res) => {
  try {
    const { visitorId, propertyId } = req.visitor;
    const { conversationId } = req.params;
    const { page = 1, limit = 30, since } = req.query;

    // Verify the conversation belongs to this visitor
    const visitor = await Visitor.findOne({ visitorId, propertyId });
    if (!visitor) return notFound(res, "Visitor not found");

    const conversation = await Conversation.findOne({
      _id:        conversationId,
      visitorId:  visitor._id,
      propertyId: visitor.propertyId,
    });
    if (!conversation) return notFound(res, "Conversation not found");

    // Build query — support `since` for reconnect catch-up
    const query = { conversationId };
    if (since) query.createdAt = { $gt: new Date(since) };

    const limitNum = parseInt(limit);
    const pageNum = parseInt(page);
    const total = await Message.countDocuments({ conversationId });

    // Page 1 must be the MOST RECENT `limit` messages (higher pages walk
    // further into the past), but messages are always returned oldest-first
    // for direct chronological rendering — so `skip` has to be counted back
    // from the end, not the start. The naive `skip = (page-1)*limit` returned
    // the OLDEST slice on page 1 instead, so a returning visitor with more
    // than one page of history saw stale old messages, not their recent ones.
    // See AUDIT_2026-09-21.md F-02. `since` (reconnect catch-up) keeps simple
    // forward paging — a cursor fetch has no "most recent page" ambiguity.
    let skip, take;
    if (since) {
      skip = (pageNum - 1) * limitNum;
      take = limitNum;
    } else {
      const end = Math.max(0, total - (pageNum - 1) * limitNum);
      skip = Math.max(0, end - limitNum);
      take = Math.max(0, end - skip);
    }

    // aiUsage (token counts + model name) is internal bookkeeping, never sent to visitors.
    const messages = await Message.find(query)
      .select("-aiUsage")
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(take);

    // Mark messages from agents as read since the visitor is viewing them
    await Message.updateMany(
      { conversationId, senderType: "agent", isRead: false },
      { isRead: true, readAt: new Date() }
    );
    // Reset unread counter for visitor
    await Conversation.findByIdAndUpdate(conversationId, { unreadByVisitor: 0 });

    return success(res, {
      // Lets the widget restore the closed/open state of the thread after a reload.
      conversation: { id: String(conversation._id), status: conversation.status },
      messages,
      pagination: {
        page:       pageNum,
        limit:      limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error("getConversationMessages error:", err);
    return error(res);
  }
};

// ─── POST /widget/report ───────────────────────────────────────────────────
// Visitor reports an issue (audit F-15). Free text, optionally scoped to a
// conversation. v1: reaches the tenant via email only (fire-and-forget, same
// as every other email notification in this service) — no dedicated
// resolution workflow yet, see AUDIT_2026-09-21.md F-15.

const reportIssue = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const { visitorId, propertyId } = req.visitor;
    const { message, conversationId } = req.body;

    const visitor = await Visitor.findOne({ visitorId, propertyId });
    if (!visitor) return notFound(res, "Visitor not found");

    const property = await Property.findById(propertyId).select("tenantId name");
    if (!property) return notFound(res, "Property not found");

    // If a conversationId was given, verify it actually belongs to this
    // visitor before including it in the report (don't let a visitor
    // reference an arbitrary conversation id in the tenant-facing email).
    let verifiedConversationId = null;
    if (conversationId) {
      const convo = await Conversation.findOne({ _id: conversationId, visitorId: visitor._id }).select("_id");
      if (convo) verifiedConversationId = convo._id.toString();
    }

    const agents = await Agent.find({ tenantId: property.tenantId, status: "active" }).select("email").lean();
    const agentEmails = agents.map((a) => a.email);

    const tenant = await require("../models/Tenant").findById(property.tenantId).select("name");

    if (agentEmails.length > 0 && (await require("../services/emailVerification.service").notificationsAllowed(property.tenantId))) {
      emailService.sendVisitorReport(
        agentEmails,
        tenant?.name || property.name,
        message,
        visitor.metadata,
        verifiedConversationId
      );
    }

    return success(res, {}, "Thanks — your report has been sent to the team.");
  } catch (err) {
    console.error("reportIssue error:", err);
    return error(res);
  }
};

// ─── POST /widget/visitor/identify ────────────────────────────────────────────
// Stores the tenant-signed identity token on the visitor session. Never logged or returned.
const identifyVisitor = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());
    const token = req.body.identityToken.trim();
    await Visitor.updateOne(
      { visitorId: req.visitor.visitorId, propertyId: req.visitor.propertyId },
      { $set: { identityToken: token || null } }
    );
    return success(res, {}, "Identity saved");
  } catch (err) {
    console.error("identifyVisitor error:", err.message);
    return error(res);
  }
};

module.exports = {
  identifyVisitor,
  initWidget,
  registerVisitor,
  getVisitorConversations,
  getConversationMessages,
  reportIssue,
};
