const express = require("express");
const { param } = require("express-validator");
const router = express.Router({ mergeParams: true });
const { restrictTo } = require("../middleware/auth.middleware");
const { requirePro } = require("../middleware/plan.middleware");
const { knowledgeFile } = require("../middleware/knowledgeUpload.middleware");
const controller = require("../controllers/knowledge.controller");

// Mounted under /api/v1/properties/:propertyId/knowledge; property.routes has
// already applied `protect`. Reading/removing works on any plan (a lapsed tenant
// can still see and clean up what they added); adding needs Pro.
const idOk = (req, res, next) =>
  /^[0-9a-fA-F]{24}$/.test(req.params.propertyId) ? next() : res.status(400).json({ status: "error", message: "Invalid property id" });

router.use(idOk, restrictTo("owner", "admin"));

router.get("/", controller.list);
router.post("/text", requirePro, controller.addText);
router.post("/file", requirePro, knowledgeFile, controller.addFile);
router.post("/site/reindex", requirePro, controller.reindexSite);
router.post("/sync-helply", requirePro, controller.syncHelply);
router.post("/search", controller.search);
router.delete("/:sourceId", [param("sourceId").isMongoId()], controller.remove);

module.exports = router;
