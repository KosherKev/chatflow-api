const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const propertyController = require("../controllers/property.controller");
const { protect, restrictTo } = require("../middleware/auth.middleware");
const { checkPropertyLimit } = require("../middleware/plan.middleware");

// All property routes require authentication
router.use(protect);

// GET /api/v1/properties
router.get("/", propertyController.listProperties);

// POST /api/v1/properties
router.post(
  "/",
  restrictTo("owner", "admin"),
  checkPropertyLimit,
  [
    body("name").trim().notEmpty().withMessage("Property name is required"),
    body("domain").optional().trim(),
  ],
  propertyController.createProperty
);

// Knowledge base for AI auto-reply (AI plan A1) — /api/v1/properties/:propertyId/knowledge/*
router.use("/:propertyId/knowledge", require("./knowledge.routes"));

// GET /api/v1/properties/:propertyId
router.get("/:propertyId", propertyController.getProperty);

// PUT /api/v1/properties/:propertyId
router.put(
  "/:propertyId",
  restrictTo("owner", "admin"),
  [
    body("name").optional().trim().notEmpty().withMessage("Name cannot be empty"),
    body("settings.color")
      .optional()
      .matches(/^#[0-9A-Fa-f]{6}$/)
      .withMessage("Color must be a valid hex code"),
    body("settings.position")
      .optional()
      .isIn(["bottom-right", "bottom-left"])
      .withMessage("Position must be bottom-right or bottom-left"),
    body("settings.logoUrl")
      .optional({ nullable: true })
      .custom((v) => v === "" || (typeof v === "string" && v.length <= 500 && /^https:\/\/[^\s"'<>]+$/.test(v)))
      .withMessage("logoUrl must be an https URL (max 500 characters)"),
    body("settings.fontFamily")
      .optional()
      .isIn(["system", "serif", "mono", "rounded"])
      .withMessage("fontFamily must be one of: system, serif, mono, rounded"),
    body("settings.bubbleIcon")
      .optional()
      .isIn(["chat", "mail", "help", "sparkle"])
      .withMessage("bubbleIcon must be one of: chat, mail, help, sparkle"),
    body("settings.aiAutoReply.enabled").optional().isBoolean().withMessage("aiAutoReply.enabled must be a boolean"),
    body("settings.aiAutoReply.fallbackMessage")
      .optional()
      .isString().trim().isLength({ min: 1, max: 300 })
      .withMessage("aiAutoReply.fallbackMessage must be 1–300 characters"),
    body("settings.helply.enabled").optional().isBoolean().withMessage("helply.enabled must be a boolean"),
    body("settings.helply.syncContent").optional().isBoolean().withMessage("helply.syncContent must be a boolean"),
    body("settings.helply.baseUrl").optional().isString().isLength({ max: 300 }).withMessage("helply.baseUrl is too long"),
    body("settings.helply.relayKey").optional().isString().isLength({ max: 200 }).withMessage("helply.relayKey is too long"),
    body("settings.welcomeMessage")
      .optional()
      .isLength({ max: 200 })
      .withMessage("Welcome message cannot exceed 200 characters"),
  ],
  propertyController.updateProperty
);

// DELETE /api/v1/properties/:propertyId
router.delete("/:propertyId", restrictTo("owner"), propertyController.deleteProperty);

// GET /api/v1/properties/:propertyId/snippet
router.get("/:propertyId/snippet", propertyController.getSnippet);

module.exports = router;
