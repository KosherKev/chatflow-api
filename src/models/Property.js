const mongoose = require("mongoose");
const { generateWidgetId } = require("../utils/generators");

const propertySchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
    },
    name: {
      type: String,
      required: [true, "Property name is required"],
      trim: true,
    },
    domain: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
      // e.g. "mywebsite.com" — used for origin validation on pro plan
    },
    widgetId: {
      type: String,
      unique: true,
      default: generateWidgetId,
    },
    settings: {
      welcomeMessage: {
        type: String,
        default: "Hi there 👋 How can we help you?",
        maxlength: 200,
      },
      color: {
        type: String,
        default: "#6366f1", // indigo
        match: [/^#[0-9A-Fa-f]{6}$/, "Color must be a valid hex code"],
      },
      position: {
        type: String,
        enum: ["bottom-right", "bottom-left"],
        default: "bottom-right",
      },
      // Pro only: restrict widget to specific domain
      domainRestrictionEnabled: {
        type: Boolean,
        default: false,
      },
      // Pro only: more sites the restriction allows, besides `domain`. Plain hosts or wildcard
      // patterns (validated and normalised by utils/visitorSecurity).
      allowedDomains: { type: [String], default: [] },
      // Pro only: operating hours
      operatingHours: {
        enabled: { type: Boolean, default: false },
        timezone: { type: String, default: "UTC" },
        schedule: {
          // Each day: { open: "09:00", close: "17:00", enabled: true }
          monday:    { open: String, close: String, enabled: { type: Boolean, default: true } },
          tuesday:   { open: String, close: String, enabled: { type: Boolean, default: true } },
          wednesday: { open: String, close: String, enabled: { type: Boolean, default: true } },
          thursday:  { open: String, close: String, enabled: { type: Boolean, default: true } },
          friday:    { open: String, close: String, enabled: { type: Boolean, default: true } },
          saturday:  { open: String, close: String, enabled: { type: Boolean, default: false } },
          sunday:    { open: String, close: String, enabled: { type: Boolean, default: false } },
        },
      },
      offlineMessage: {
        type: String,
        default: "We're currently offline. Leave us a message and we'll get back to you.",
        maxlength: 300,
      },
      // Pro only: auto-response when no agent is available
      autoResponse: {
        enabled: { type: Boolean, default: false },
        message: {
          type: String,
          default: "Thanks for reaching out! An agent will be with you shortly.",
        },
      },
      showBranding: {
        type: Boolean,
        default: true,
      },
      // Pro only: AI auto-reply (see AI_AUTOREPLY_PLAN.md). Answers from the
      // property's knowledge base when no agent is online; costs credits.
      aiAutoReply: {
        enabled: { type: Boolean, default: false },
        fallbackMessage: {
          type: String,
          default: "Thanks for your message! A team member will get back to you as soon as they're online.",
          maxlength: 300,
        },
      },
      // Pro only: use Helply (external AI) instead of the built-in model for AI replies.
      // relayKeyEnc is encrypted and select:false; clients only ever see relayKeyPrefix.
      helply: {
        enabled: { type: Boolean, default: false },
        baseUrl: { type: String, default: null, maxlength: 300 },
        relayKeyEnc: { type: String, default: null, select: false },
        relayKeyPrefix: { type: String, default: null },
        // `cursor` of the last GET /v1/relay/replies page handled (ISO time, inclusive on Helply's side).
        repliesCursor: { type: String, default: null, maxlength: 64, select: false },
        // Content sync to Helply (needs HELPLY_CONTENT_SYNC_ENABLED=true on the server). null = follow `enabled`.
        syncContent: { type: Boolean, default: null },
        syncStatus: { type: String, enum: ["idle", "syncing", "synced", "failed", "unavailable", "key_rejected"], default: "idle" },
        syncedAt: { type: Date, default: null },
        syncedItems: { type: Number, default: 0 },
        syncError: { type: String, default: null, maxlength: 300 },
        syncNote: { type: String, default: null, maxlength: 300 },
        syncPages: { type: Number, default: 0 },     // pages / documents currently held by Helply from us
        syncDocs: { type: Number, default: 0 },
        syncStartedAt: { type: Date, default: null },
        syncRerun: { type: Boolean, default: false }, // a trigger arrived while a sync was running
      },
      // Pro only: widget appearance (audit F-19). Only allowlisted values —
      // no arbitrary CSS or font URLs.
      logoUrl: { type: String, default: null, maxlength: 500 }, // https image shown in the panel header
      fontFamily: {
        type: String,
        enum: ["system", "serif", "mono", "rounded"],
        default: "system",
      },
      bubbleIcon: {
        type: String,
        enum: ["chat", "mail", "help", "sparkle"],
        default: "chat",
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  }
);

// Index for fast lookups by widgetId (used on every widget init)
// Note: widgetId already has unique:true which creates an index — only add tenantId
propertySchema.index({ tenantId: 1 });

const Property = mongoose.model("Property", propertySchema);
module.exports = Property;
